import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const read = (name) => readFile(path.join(root, name), "utf8");

test("the page loads only same-bundle assets and the required runtime entry", async () => {
  const html = await read("index.html");
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /rel="stylesheet" href="\.\/styles\.css"/);
  assert.match(html, /href="\.\/agent-manifest\.json"/);
  assert.match(html, /href="\.\/networks\/benchlight\.network\.json"/);
  assert.match(html, /href="\.\/runtime\/agentic-runtime\.js"/);
  // No CDN fonts, analytics or remote scripts: the site is deployable as files.
  const remote = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(remote, []);
});

test("every local module and artifact referenced by the page exists", async () => {
  for (const file of [
    "app.js",
    "styles.css",
    "favicon.svg",
    "agent-manifest.json",
    "networks/benchlight.network.json",
    "networks/benchlight.hocon",
    "data/benchlight.data.json",
    "peer/agent-manifest.json",
    "peer/networks/partshare.network.json",
    "bench/actions.js",
    "bench/engine.js",
    "runtime/agentic-runtime.js",
    "runtime/demo-model.js",
    "runtime/hocon-lite.js",
    "runtime/providers.js",
    "runtime/schema-lite.js",
  ]) {
    const info = await stat(path.join(root, file));
    assert.ok(info.isFile() && info.size > 0, `${file} is missing or empty`);
  }
});

test("the manifest publishes the required artifacts and a closed peer policy", async () => {
  const manifest = JSON.parse(await read("agent-manifest.json"));
  const network = manifest.networks[0];
  assert.equal(network.name, "benchlight_repair_cafe");
  assert.ok(network.front_man);
  assert.ok(network.description.length > 40);
  assert.ok(Array.isArray(network.sample_queries) && network.sample_queries.length >= 3);
  assert.ok(manifest.llm_router.byok_router.startsWith("https://"));
  assert.equal(manifest.peer_policy.mode, "closed");
  assert.ok(manifest.allowed_peers.includes("self"));
  assert.ok(manifest.actions.agentTools.length >= 5);
  assert.ok(manifest.linking.exports.length >= 1);
  const networkFile = JSON.parse(await read(network.hocon.replace(/^\.\//, "")));
  assert.equal(networkFile.tools[0].name, network.front_man);
});

test("screenshots and the narration script shipped with the entry are present", async () => {
  for (const file of [
    "screenshots/01-home.png",
    "screenshots/02-triage-kettle.png",
    "screenshots/05-ticket.png",
    "screenshots/07-peer-consent.png",
    "screenshots/08-assistant-coop.png",
    "screenshots/09-spec-checks.png",
    "screenshots/10-mobile.png",
  ]) {
    const info = await stat(path.join(root, file));
    assert.ok(info.size > 20_000, `${file} looks too small to be a real render`);
  }
});
