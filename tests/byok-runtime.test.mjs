import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { AgenticRuntime } from "../runtime/agentic-runtime.js";
import { registerBenchlightActions } from "../bench/actions.js";
import { createSessionState } from "../bench/engine.js";
import { startServer } from "../tools/static-server.mjs";

const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const data = JSON.parse(await readFile(path.join(repoRoot, "data/benchlight.data.json"), "utf8"));
const KEY = "sk-test-BYOK-DO-NOT-LEAK-987654";
const realFetch = globalThis.fetch;
let site;

before(async () => {
  site = await startServer({ root: repoRoot, port: 0 });
});

after(async () => {
  globalThis.fetch = realFetch;
  await site.close();
});

test("a BYOK run reaches the router, executes a site action and never leaks the key", async () => {
  const routerCalls = [];
  const replies = [
    {
      choices: [{
        message: {
          content: "",
          tool_calls: [{
            id: "call_state",
            type: "function",
            function: { name: "website_get_site_state", arguments: "{\"include_slots\":true}" },
          }],
        },
      }],
    },
    { choices: [{ message: { content: "The key path works. Two bench slots are open." } }] },
  ];

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/chat/completions")) {
      routerCalls.push({ url: target, init });
      return new Response(JSON.stringify(replies.shift()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(url, init);
  };

  const state = createSessionState();
  const events = [];
  const runtime = new AgenticRuntime({
    manifestUrl: `${site.origin}/agent-manifest.json`,
    networkName: "benchlight_repair_cafe",
    inference: {
      provider: "openai",
      baseUrl: "https://router.example/v1",
      model: "test-model",
      apiKey: KEY,
    },
  });
  runtime.setEventHandler((event) => events.push(event));
  registerBenchlightActions(runtime, { data, state });
  const loaded = await runtime.load();
  assert.equal(loaded.ok, true, loaded.errors?.join("; "));

  const result = await runtime.run("What is on the bench right now?");
  assert.equal(result.ok, true, result.error?.message);
  assert.match(result.text, /key path works/i);
  assert.equal(result.trace.length, 1);
  assert.equal(result.trace[0].tool, "website_get_site_state");
  assert.equal(result.trace[0].status, "succeeded");

  assert.equal(routerCalls.length, 2);
  for (const call of routerCalls) {
    assert.equal(call.url, "https://router.example/v1/chat/completions");
    assert.equal(call.init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(call.init.credentials, "omit");
    assert.equal(JSON.stringify(call.init.body).includes(KEY), false);
  }
  // No trace, event, tool result or answer may carry the credential.
  assert.equal(JSON.stringify(events).includes(KEY), false);
  assert.equal(JSON.stringify(result).includes(KEY), false);

  globalThis.fetch = realFetch;
});

test("a router failure stops the run with a redacted, visible error", async () => {
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/chat/completions")) {
      return new Response(`upstream rejected ${KEY}`, { status: 401 });
    }
    return realFetch(url, init);
  };
  const runtime = new AgenticRuntime({
    manifestUrl: `${site.origin}/agent-manifest.json`,
    networkName: "benchlight_repair_cafe",
    inference: { provider: "openai", baseUrl: "https://router.example/v1", model: "m", apiKey: KEY },
  });
  registerBenchlightActions(runtime, { data, state: createSessionState() });
  await runtime.load();
  const result = await runtime.run("My kettle stays cold.");
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "provider_error");
  assert.equal(result.error.detail.code, "router_error");
  assert.match(result.error.message, /401/);
  assert.equal(result.error.message.includes(KEY), false);
  globalThis.fetch = realFetch;
});
