import test from "node:test";
import assert from "node:assert/strict";
import { chatCompletionsUrl, completeWithOpenAI, ProviderError, redact } from "../runtime/providers.js";

const KEY = "sk-test-DO-NOT-LEAK-123456";
const realFetch = globalThis.fetch;

function streamOf(parts) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

function sseResponse(parts) {
  return new Response(streamOf(parts), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("router URLs are normalised and credential-shaped text is redacted", () => {
  assert.equal(chatCompletionsUrl("https://api.example.com/v1/"), "https://api.example.com/v1/chat/completions");
  assert.equal(
    chatCompletionsUrl("https://api.example.com/v1/chat/completions"),
    "https://api.example.com/v1/chat/completions",
  );
  assert.throws(() => chatCompletionsUrl("  "), (error) => error.code === "router_missing");
  assert.equal(redact("upstream said sk-test-DO-NOT-LEAK-123456", KEY).includes(KEY), false);
  assert.match(redact(`failure for ${KEY}`, KEY), /\[redacted\]/);
});

test("a non-streaming completion keeps the key in the header only", async () => {
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Use the fuse.", tool_calls: [{ id: "c1", function: { name: "website_get_guide", arguments: "{\"guide_id\":\"kettle_no_heat\"}" } }] } }],
      usage: { total_tokens: 12 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const deltas = [];
    const reply = await completeWithOpenAI({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      model: "test-model",
      baseUrl: "https://router.example/v1",
      apiKey: KEY,
      onDelta: (text) => deltas.push(text),
    });
    assert.equal(seen.url, "https://router.example/v1/chat/completions");
    assert.equal(seen.init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(seen.init.credentials, "omit");
    assert.equal(JSON.stringify(seen.init.body).includes(KEY), false);
    assert.equal(seen.url.includes(KEY), false);
    assert.equal(reply.text, "Use the fuse.");
    assert.equal(reply.tool_calls[0].function.name, "website_get_guide");
    assert.deepEqual(deltas, ["Use the fuse."]);
    assert.equal(reply.usage.total_tokens, 12);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("streamed deltas and fragmented tool calls are reassembled", async () => {
  const event = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
  const args = '{"skus":["KET-FUSE-10A"]}';
  // Split one tool call across events, and split an SSE frame across chunks.
  const frames = [
    event({ choices: [{ delta: { content: "Checking " } }] }),
    event({ choices: [{ delta: { content: "the shelf." } }] }),
  ];
  const toolOne = event({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "website_check_", arguments: args.slice(0, 9) } }] } }],
  });
  const toolTwo = event({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "parts", arguments: args.slice(9) } }] } }],
  });
  const usage = event({ choices: [], usage: { total_tokens: 9 } });
  const stream = [...frames, toolOne.slice(0, 25), toolOne.slice(25), toolTwo, usage, "data: [DONE]\n\n"];
  globalThis.fetch = async () => sseResponse(stream);
  try {
    const deltas = [];
    const reply = await completeWithOpenAI({
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "website_check_parts", description: "x", parameters: { type: "object" } } }],
      model: "m",
      baseUrl: "https://router.example/v1",
      apiKey: KEY,
      onDelta: (text) => deltas.push(text),
    });
    assert.equal(reply.text, "Checking the shelf.");
    assert.deepEqual(deltas, ["Checking ", "the shelf."]);
    assert.equal(reply.tool_calls.length, 1);
    assert.equal(reply.tool_calls[0].function.name, "website_check_parts");
    assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments), { skus: ["KET-FUSE-10A"] });
    assert.equal(reply.usage.total_tokens, 9);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("router errors are surfaced with the key redacted", async () => {
  globalThis.fetch = async () => new Response(`bad key ${KEY}`, { status: 401 });
  try {
    await assert.rejects(
      completeWithOpenAI({ messages: [], tools: [], model: "m", baseUrl: "https://router.example", apiKey: KEY }),
      (error) => error instanceof ProviderError && error.code === "router_error" && !error.message.includes(KEY),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an aborted request and a missing model are honest errors", async () => {
  globalThis.fetch = async () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  };
  try {
    await assert.rejects(
      completeWithOpenAI({ messages: [], tools: [], model: "m", baseUrl: "https://router.example", apiKey: KEY }),
      (error) => error.code === "aborted",
    );
    await assert.rejects(
      completeWithOpenAI({ messages: [], tools: [], model: "", baseUrl: "https://router.example", apiKey: KEY }),
      (error) => error.code === "model_missing",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
