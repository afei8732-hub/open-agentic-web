#!/usr/bin/env node
/**
 * Publish the authored HOCON network as the resolved JSON file the manifest
 * points at.
 *
 * The point is not to invent a build system: it is to prove that the published
 * artifact is a deterministic function of the authored source, that it stays
 * inside the portable HOCON subset, and that it passes the same validation the
 * browser will run before any model call.
 *
 *   node tools/build-network.mjs           # write the published files
 *   node tools/build-network.mjs --check   # fail if they are stale
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseHocon, resolveStrings } from "../runtime/hocon-lite.js";
import { validateManifest, validateNetwork } from "../runtime/agentic-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");

const jobs = [
  {
    source: "networks/benchlight.hocon",
    target: "networks/benchlight.network.json",
    manifest: "agent-manifest.json",
    network: "benchlight_repair_cafe",
    frontMan: "bench_concierge",
  },
  {
    source: "peer/networks/partshare.network.json",
    target: "peer/networks/partshare.network.json",
    manifest: "peer/agent-manifest.json",
    network: "partshare",
    frontMan: "donor_scout",
  },
];

let failed = false;

for (const job of jobs) {
  const sourceText = await readFile(path.join(root, job.source), "utf8");
  let tree;
  try {
    tree = parseHocon(sourceText);
  } catch (error) {
    console.error(`✗ ${job.source}: ${error.message}`);
    failed = true;
    continue;
  }
  const resolved = resolveStrings(tree, tree?.commondefs?.replacement_strings || {});

  const manifest = JSON.parse(await readFile(path.join(root, job.manifest), "utf8"));
  const manifestCheck = validateManifest(manifest);
  if (manifestCheck.errors.length) {
    console.error(`✗ ${job.manifest}:\n  ${manifestCheck.errors.join("\n  ")}`);
    failed = true;
    continue;
  }
  const entry = manifest.networks.find((n) => n.name === job.network);
  if (!entry) {
    console.error(`✗ ${job.manifest} has no network "${job.network}"`);
    failed = true;
    continue;
  }
  const networkCheck = validateNetwork(resolved, { frontMan: entry.front_man || job.frontMan });
  if (networkCheck.errors.length) {
    console.error(`✗ ${job.source} failed network validation:\n  ${networkCheck.errors.join("\n  ")}`);
    failed = true;
    continue;
  }
  for (const warning of networkCheck.warnings) console.warn(`! ${job.source}: ${warning}`);

  const output = `${JSON.stringify(resolved, null, 2)}\n`;
  if (checkOnly) {
    const current = await readFile(path.join(root, job.target), "utf8");
    if (current !== output) {
      console.error(`✗ ${job.target} is stale; run node tools/build-network.mjs`);
      failed = true;
    } else {
      console.log(`✓ ${job.target} is up to date (${output.length} bytes)`);
    }
    continue;
  }
  await writeFile(path.join(root, job.target), output, "utf8");
  console.log(
    `✓ ${job.source} → ${job.target} (${networkCheck.graph.agents.size} agents, ${networkCheck.graph.peerLinks.length} peer links, ${output.length} bytes)`,
  );
}

process.exit(failed ? 1 : 0);
