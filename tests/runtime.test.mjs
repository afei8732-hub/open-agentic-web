import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgenticRuntime, RuntimeError, validateManifest, validateNetwork, sanitisePeerArgs } from "../runtime/agentic-runtime.js";
import { registerBenchlightActions } from "../bench/actions.js";
import { createSessionState } from "../bench/engine.js";
import { startServer } from "../tools/static-server.mjs";

const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const data = JSON.parse(await readFile(path.join(repoRoot, "data/benchlight.data.json"), "utf8"));
const network = JSON.parse(await readFile(path.join(repoRoot, "networks/benchlight.network.json"), "utf8"));

/** @type {{origin: string, close: () => Promise<void>}} */
let site;
/** @type {AgenticRuntime[]} */
const runtimes = [];

before(async () => {
  site = await startServer({ root: repoRoot, port: 0 });
});

after(async () => {
  await site.close();
});

/**
 * @param {object} [options]
 */
function makeRuntime(options = {}) {
  const state = createSessionState();
  const events = [];
  const runtime = new AgenticRuntime({
    manifestUrl: `${site.origin}/agent-manifest.json`,
    networkName: "benchlight_repair_cafe",
    confirm: async () => true,
    consent: async () => true,
    ...options,
  });
  runtime.setEventHandler((event) => events.push(event));
  registerBenchlightActions(runtime, { data, state });
  runtimes.push(runtime);
  return { runtime, state, events };
}

const KETTLE = "My kettle K-1200 stays cold. What parts will I need?";
const BOOKING = "The lamp will not light. Book me in, I'm Sam.";

test("the shipped manifest and network validate and describe the graph", async () => {
  const { runtime, events } = makeRuntime();
  const loaded = await runtime.load();
  assert.equal(loaded.ok, true, loaded.errors.join("; "));
  const description = runtime.describe();
  assert.deepEqual(description.agents, ["bench_concierge", "fault_triage", "bench_planner", "shelf_keeper", "bench_scribe"]);
  assert.equal(description.frontMan, "bench_concierge");
  assert.equal(description.actions.length, 9);
  assert.equal(description.peerLinks.length, 1);
  assert.match(description.peerLinks[0].url, /\/peer\/partshare$/);
  assert.ok(events.some((e) => e.type === "network_loaded"));
});

test("a requested network name must match the manifest exactly", async () => {
  const runtime = new AgenticRuntime({
    manifestUrl: `${site.origin}/agent-manifest.json`,
    networkName: "not_published_here",
  });
  const loaded = await runtime.load();
  assert.equal(loaded.ok, false);
  assert.equal(loaded.error.code, "unknown_network");
  assert.match(loaded.error.message, /not_published_here/);
  assert.match(loaded.errors.join("; "), /not_published_here/);
});

test("a keyless run streams an answer grounded in tool results", async () => {
  const { runtime, events } = makeRuntime();
  await runtime.load();
  const result = await runtime.run(KETTLE);
  assert.equal(result.ok, true, result.error?.message);
  assert.match(result.text, /Kettle stays cold/);
  assert.match(result.text, /40 minutes/);
  assert.match(result.text, /KET-ELEM-1500/);
  const tools = result.trace.map((t) => t.tool);
  assert.deepEqual(tools, ["website_find_faults", "website_get_guide", "website_plan_session", "website_check_parts"]);
  assert.ok(result.trace.every((t) => t.status === "succeeded"));
  assert.ok(events.some((e) => e.type === "delta" && e.text.length > 0));
  assert.ok(events.filter((e) => e.type === "run_start").length === 1);
});

test("a stop-class item is refused with a referral and no ticket", async () => {
  const { runtime, state, events } = makeRuntime();
  await runtime.load();
  const result = await runtime.run("My microwave sparks and hums when I run it.");
  assert.equal(result.ok, true);
  assert.match(result.text, /stop-class/i);
  assert.match(result.text, /ticket/i);
  assert.equal(state.bookings.length, 0);
  assert.equal(result.trace.some((t) => t.tool === "website_book_bench"), false);
  assert.equal(events.some((e) => e.type === "action_confirmed"), false);
});

test("booking is a confirmed write that produces a printable ticket", async () => {
  const confirmations = [];
  const { runtime, state } = makeRuntime({
    privateContext: { visitor_name: "Sam", contact: "sam@example.com", postcode: "EC1 4AA", notes: "" },
    confirm: async (request) => {
      confirmations.push(request);
      return true;
    },
  });
  await runtime.load();
  const result = await runtime.run(BOOKING);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].action, "book_bench");
  assert.equal(confirmations[0].effect, "write");
  assert.equal(confirmations[0].destination, site.origin);
  assert.equal(state.bookings.length, 1);
  assert.match(state.bookings[0].ticket_id, /^BL-\d{3}$/);
  assert.match(result.text, /BL-001/);
  assert.match(result.text, /Bench ticket/);
});

test("a declined write changes nothing and is not retried", async () => {
  const { runtime, state } = makeRuntime({
    confirm: async () => false,
    privateContext: { visitor_name: "Sam" },
  });
  await runtime.load();
  const result = await runtime.run(BOOKING);
  assert.equal(result.ok, true);
  assert.equal(state.bookings.length, 0);
  assert.match(result.text, /declined|cancelled|Nothing/i);
  assert.equal(result.trace.some((t) => t.tool === "website_book_bench" && t.status === "cancelled"), true);
});

test("a peer network loads from a second origin after consent and shares only allow-listed fields", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "benchlight-peer-"));
  const peer = await startServer({ root: repoRoot, port: 0 });
  const manifest = {
    brand: "Test caller",
    networks: [{ name: "caller", front_man: "desk", hocon: "./networks/caller.network.json" }],
    allowed_peers: [peer.origin],
    peer_policy: { mode: "closed" },
    actions: { agentTools: [] },
  };
  const callerNetwork = {
    metadata: { description: "A caller that can ask the donor co-op." },
    max_steps: 6,
    tools: [
      {
        name: "desk",
        function: { description: "asks the co-op" },
        instructions: "Ask the co-op for donor parts.",
        tools: [
          {
            url: `${peer.origin}/peer/partshare`,
            network: "partshare",
            allowed_private_fields: ["appliance_model", "part_numbers", "region"],
          },
        ],
      },
    ],
  };
  await writeFile(path.join(tmp, "agent-manifest.json"), JSON.stringify(manifest));
  await writeFile(path.join(tmp, "networks", "caller.network.json"), JSON.stringify(callerNetwork)).catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(tmp, "networks"), { recursive: true });
    await writeFile(path.join(tmp, "networks", "caller.network.json"), JSON.stringify(callerNetwork));
  });
  const caller = await startServer({ root: tmp, port: 0 });

  const consentRequests = [];
  const fetched = [];
  const apiKey = "sk-test-DO-NOT-LEAK";
  const runtime = new AgenticRuntime({
    manifestUrl: `${caller.origin}/agent-manifest.json`,
    networkName: "caller",
    inference: { provider: "demo", baseUrl: "https://router.invalid/v1", model: "test", apiKey },
    privateContext: {
      visitor_name: "Sam",
      contact: "sam@example.com",
      postcode: "EC1 4AA",
      notes: "buzzer is broken",
      region: "Estuary County",
    },
    consent: async (request) => {
      consentRequests.push(request);
      return true;
    },
    fetchImpl: async (url, init) => {
      fetched.push(String(url));
      return fetch(url, init);
    },
  });
  const events = [];
  runtime.setEventHandler((event) => events.push(event));
  const loaded = await runtime.load();
  assert.equal(loaded.ok, true, loaded.errors.join("; "));

  const link = runtime.graph.peerLinks[0];
  const ctx = {
    runId: "test",
    startedAt: Date.now(),
    deadline: Date.now() + 60_000,
    depth: 0,
    compositionDepth: 0,
    shared: { agentCalls: 1, remoteCalls: 0 },
    stack: [],
    privateContext: runtime.privateContext,
    unknownWrites: new Map(),
    trace: [],
    signal: null,
  };
  const result = await runtime._callPeer(
    link,
    {
      part_numbers: ["TOA-SWITCH-2"],
      appliance_model: "Morningfield T4",
      visitor_name: "Sam",
      contact: "sam@example.com",
      request: "Do you have TOA-SWITCH-2? My name is Sam, email sam@example.com.",
    },
    ctx,
  );

  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.match(result.text, /TOA-SWITCH-2/);
  assert.match(result.text, /Morningfield T4/);
  assert.equal(result.text.includes("sam@example.com"), false);
  assert.equal(result.text.includes("EC1"), false);
  assert.deepEqual(Object.keys(result.shared_fields).sort(), ["appliance_model", "part_numbers", "region"]);
  assert.ok(result.withheld_fields.includes("visitor_name"));
  assert.ok(result.withheld_fields.includes("contact"));
  assert.equal(consentRequests.length, 1);
  assert.deepEqual(consentRequests[0].allowed_fields.sort(), ["appliance_model", "part_numbers", "region"]);
  assert.ok(consentRequests[0].private_fields.includes("contact"));
  assert.equal(fetched.some((url) => url === `${peer.origin}/peer/agent-manifest.json`), true);
  assert.equal(fetched.some((url) => url === `${peer.origin}/peer/networks/partshare.network.json`), true);
  assert.equal(fetched.some((url) => url.includes(apiKey)), false);
  assert.ok(events.some((e) => e.type === "peer_sanitised" && e.removed.includes("contact")));

  // Second call in the same session reuses the approval, but still re-fetches
  // nothing new, and the peer never sees a withheld field.
  const again = await runtime._callPeer(link, { part_numbers: ["TOA-SWITCH-2"], request: "again" }, ctx);
  assert.equal(again.status, "succeeded");
  assert.equal(consentRequests.length, 1);

  await caller.close();
  await peer.close();
});

test("a denied consent sends nothing and explains the refusal", async () => {
  const { runtime } = makeRuntime();
  await runtime.load();
  const link = runtime.graph.peerLinks[0];
  const consentRequests = [];
  runtime.consent = async (request) => {
    consentRequests.push(request);
    return false;
  };
  const ctx = {
    runId: "test",
    startedAt: Date.now(),
    deadline: Date.now() + 60_000,
    depth: 0,
    compositionDepth: 0,
    shared: { agentCalls: 1, remoteCalls: 0 },
    stack: [],
    privateContext: {},
    unknownWrites: new Map(),
    trace: [],
    signal: null,
  };
  const result = await runtime._callPeer(link, { request: "lookup" }, ctx);
  assert.equal(result.status, "denied");
  assert.match(result.reason, /declined/);
  assert.equal(consentRequests.length, 1);
});

test("an origin outside allowed_peers is refused before any fetch", async () => {
  const { runtime } = makeRuntime();
  await runtime.load();
  const fetched = [];
  const original = runtime.fetchImpl;
  runtime.fetchImpl = async (url, init) => {
    fetched.push(String(url));
    return original(url, init);
  };
  const link = { ...runtime.graph.peerLinks[0], url: "http://127.0.0.1:9/partshare", network: "partshare" };
  const ctx = {
    runId: "test",
    startedAt: Date.now(),
    deadline: Date.now() + 60_000,
    depth: 0,
    compositionDepth: 0,
    shared: { agentCalls: 1, remoteCalls: 0 },
    stack: [],
    privateContext: {},
    unknownWrites: new Map(),
    trace: [],
    signal: null,
  };
  const result = await runtime._callPeer(link, { request: "lookup" }, ctx);
  assert.equal(result.status, "denied");
  assert.match(result.reason, /allowed_peers/);
  assert.deepEqual(fetched, []);
});

test("validateNetwork refuses cycles, duplicates, executable definitions and a missing front agent", () => {
  const base = (agents) => ({ max_steps: 6, tools: agents });
  const agent = (name, tools = []) => ({
    name,
    function: { description: `${name} agent` },
    instructions: `You are ${name}.`,
    tools,
  });

  const cycle = validateNetwork(base([agent("a", ["b"]), agent("b", ["a"])]), { frontMan: "a" });
  assert.equal(cycle.errors.some((e) => /composition cycle/.test(e)), true);

  const duplicate = validateNetwork(base([agent("a"), agent("a")]), { frontMan: "a" });
  assert.equal(duplicate.errors.some((e) => /duplicated/.test(e)), true);

  const executable = agent("a");
  executable.class = "EvilAgent";
  const executableCheck = validateNetwork(base([executable]), { frontMan: "a" });
  assert.equal(executableCheck.errors.some((e) => /executable definition/.test(e)), true);

  const missing = validateNetwork(base([agent("a")]), { frontMan: "nope" });
  assert.equal(missing.errors.some((e) => /front agent "nope"/.test(e)), true);

  const unknownKey = validateNetwork({ ...base([agent("a")]), script: "run()" }, { frontMan: "a" });
  assert.equal(unknownKey.errors.some((e) => /unsupported top-level key/.test(e)), true);

  const good = validateNetwork(base([agent("a", ["b"]), agent("b")]), { frontMan: "a" });
  assert.deepEqual(good.errors, []);
  assert.equal(good.graph.agents.size, 2);
});

test("an invalid published network fails before any model call", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "benchlight-invalid-"));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(tmp, "networks"), { recursive: true });
  await writeFile(
    path.join(tmp, "agent-manifest.json"),
    JSON.stringify({
      brand: "Broken",
      networks: [{ name: "broken", front_man: "a", hocon: "./networks/broken.network.json" }],
      actions: { agentTools: [] },
    }),
  );
  await writeFile(
    path.join(tmp, "networks", "broken.network.json"),
    JSON.stringify({
      max_steps: 4,
      tools: [
        { name: "a", function: { description: "a" }, instructions: "a", tools: ["b"] },
        { name: "b", function: { description: "b" }, instructions: "b", tools: ["a"] },
      ],
    }),
  );
  const server = await startServer({ root: tmp, port: 0 });
  const modelCalls = [];
  const runtime = new AgenticRuntime({
    manifestUrl: `${server.origin}/agent-manifest.json`,
    networkName: "broken",
    inference: { provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "x", apiKey: "sk-test" },
    fetchImpl: async (url, init) => {
      if (String(url).includes("/chat/completions")) modelCalls.push(String(url));
      return fetch(url, init);
    },
  });
  const loaded = await runtime.load();
  assert.equal(loaded.ok, false);
  assert.equal(loaded.errors.some((e) => /composition cycle/.test(e)), true);
  assert.deepEqual(modelCalls, []);
  await server.close();
});

test("invalid arguments never reach the handler; a write timeout is unknown and is not retried", async () => {
  const runtime = new AgenticRuntime({
    manifest: { brand: "Test", networks: [], actions: { agentTools: ["write_slow", "read_slow"] } },
    confirmed: true,
  });
  let handlerCalls = 0;
  let release;
  runtime.registerAction({
    name: "write_slow",
    description: "A write that hangs.",
    effect: "write",
    inputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false },
    timeoutMs: 30,
    execute: () => {
      handlerCalls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  runtime.registerAction({
    name: "read_slow",
    description: "A read that hangs.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    timeoutMs: 30,
    execute: () => {
      handlerCalls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });

  const ctx = { privateContext: {}, unknownWrites: new Map(), signal: null };
  const invalid = await runtime._callAction("write_slow", { n: "not a number" }, ctx);
  assert.equal(invalid.status, "invalid_arguments");
  assert.equal(handlerCalls, 0);

  const unknown = await runtime._callAction("write_slow", { n: 1 }, ctx);
  assert.equal(unknown.status, "unknown");
  assert.equal(handlerCalls, 1);

  const retried = await runtime._callAction("write_slow", { n: 1 }, ctx);
  assert.equal(retried.status, "blocked");
  assert.equal(handlerCalls, 1);
  release?.(true);

  const readTimeout = await runtime._callAction("read_slow", {}, ctx);
  assert.equal(readTimeout.status, "error");
  assert.match(readTimeout.reason, /Nothing was changed/);
});

test("writes require confirmation and a decline is a cancelled call", async () => {
  let executed = 0;
  const approvals = [];
  const runtime = new AgenticRuntime({
    manifest: { brand: "Test", networks: [], actions: { agentTools: ["book"] } },
    confirm: async (request) => {
      approvals.push(request);
      return false;
    },
  });
  runtime.registerAction({
    name: "book",
    description: "Book something.",
    effect: "write",
    inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"], additionalProperties: false },
    execute: () => {
      executed += 1;
      return { ok: true };
    },
  });
  const ctx = { privateContext: {}, unknownWrites: new Map(), signal: null };
  const result = await runtime._callAction("book", { who: "Sam" }, ctx);
  assert.equal(result.status, "cancelled");
  assert.equal(executed, 0);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].effect, "write");
});

test("peer arguments are stripped of withheld visitor fields", () => {
  const { args, removed } = sanitisePeerArgs(
    { part_numbers: ["A-1"], visitor_name: "Sam", nested: { contact: "sam@example.com" }, request: "mail sam@example.com" },
    new Set(["part_numbers"]),
    { visitor_name: "Sam", contact: "sam@example.com" },
  );
  assert.equal("visitor_name" in args, false);
  assert.equal(args.request.includes("sam@example.com"), false);
  assert.equal(args.request.includes("[withheld]"), true);
  assert.ok(removed.includes("visitor_name"));
  assert.ok(removed.includes("contact"));
});

test("elapsed time and agent-call budgets stop a run with a visible reason", async () => {
  const { runtime } = makeRuntime({ budgets: { max_elapsed_ms: 0 } });
  await runtime.load();
  const result = await runtime.run(KETTLE);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "budget_exceeded");
  assert.match(result.error.message, /Elapsed time/);

  const { runtime: runtime2 } = makeRuntime();
  await runtime2.load();
  const ctx = {
    runId: "test",
    startedAt: Date.now(),
    deadline: Date.now() + 60_000,
    depth: 0,
    compositionDepth: 0,
    shared: { agentCalls: 99, remoteCalls: 0 },
    stack: [],
    privateContext: {},
    unknownWrites: new Map(),
    trace: [],
    signal: null,
  };
  assert.throws(() => runtime2._checkBudget(ctx), (error) => error instanceof RuntimeError && error.code === "budget_exceeded");
  const cycleCtx = { ...ctx, stack: ["bench_concierge"] };
  await assert.rejects(() => runtime2._runAgent("bench_concierge", "x", cycleCtx), (error) => error.code === "composition_cycle");
});

test("bounded history keeps the system prompt and never starts on an orphan tool result", () => {
  const { runtime } = makeRuntime();
  const messages = [{ role: "system", content: "s" }, { role: "user", content: "u" }];
  for (let i = 0; i < 60; i += 1) messages.push({ role: "tool", tool_call_id: `c${i}`, content: "{}" });
  runtime._trimHistory(messages);
  assert.equal(messages[0].role, "system");
  assert.ok(messages.length <= runtime.budgets.max_history_messages);
  assert.notEqual(messages[1].role, "tool");
});

test("validateManifest rejects missing networks and bad peer policies", () => {
  assert.equal(validateManifest({}).errors.length > 0, true);
  assert.equal(validateManifest({ brand: "x", networks: [] }).errors.length > 0, true);
  const bad = validateManifest({
    brand: "x",
    networks: [{ name: "ok", front_man: "a", hocon: "./n.json" }],
    peer_policy: { mode: "sometimes" },
  });
  assert.equal(bad.errors.some((e) => /peer_policy.mode/.test(e)), true);
});
