#!/usr/bin/env node
/**
 * Record a silent screen demo of the real page with headless Chromium's
 * DevTools screencast, then mux the timestamped frames to demo.mp4 with ffmpeg.
 * A human narrates over it from VIDEO_SCRIPT.md.
 *
 *   node tools/demo.mjs
 *
 * No audio is recorded, no key is typed, and every server binds 127.0.0.1 on an
 * ephemeral port. Frames are written outside the repository and removed after
 * the encode.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./static-server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const framesDir = path.join(tmpdir(), "benchlight-demo-frames");
const output = path.join(root, "demo.mp4");
const chrome = process.env.CHROMIUM || "/usr/bin/chromium";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
        return;
      }
      const key = `${message.sessionId || ""}:${message.method}`;
      for (const fn of this.listeners.get(key) || []) fn(message.params);
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn, sessionId = "") {
    const key = `${sessionId}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
    return () => {
      const list = this.listeners.get(key) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
  }
}

async function launch() {
  const profileDir = await import("node:fs/promises").then((fs) => fs.mkdtemp(path.join(tmpdir(), "benchlight-demo-chrome-")));
  const child = spawn(chrome, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
    "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profileDir}`,
    "--window-size=1280,800", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`Chromium did not expose DevTools.\n${buffer}`)), 20000);
    child.stderr.on("data", (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chromium exited early (${code}).`)); });
  });
  return { child, wsUrl, profileDir };
}

async function main() {
  await rm(framesDir, { recursive: true, force: true });
  await mkdir(framesDir, { recursive: true });
  const site = await startServer({ root, port: 0 });
  const { child, wsUrl, profileDir } = await launch();
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const cdp = new CDP(socket);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
  }, sessionId);

  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  };
  const waitFor = async (expression, timeoutMs = 15000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(expression)) return;
      await sleep(120);
    }
    throw new Error(`Timeout: ${expression}`);
  };
  const scrollTo = async (selector, block = "start", settle = 1300) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: ${JSON.stringify(block)}, behavior: "smooth" })`);
    await sleep(settle);
  };
  const typeInto = async (selector, text) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    const chunks = text.match(/[\s\S]{1,10}/g) || [text];
    for (const chunk of chunks) {
      await cdp.send("Input.insertText", { text: chunk }, sessionId);
      await sleep(45);
    }
  };

  const frames = [];
  let frameCount = 0;
  cdp.on("Page.screencastFrame", (params) => {
    const name = path.join(framesDir, `frame-${String(frameCount++).padStart(5, "0")}.jpg`);
    frames.push({ name, ts: params.metadata.timestamp });
    cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }, sessionId).catch(() => {});
    writeFile(name, Buffer.from(params.data, "base64")).catch(() => { /* dropped frame */ });
  }, sessionId);
  await cdp.send("Page.startScreencast", {
    format: "jpeg", quality: 82, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1,
  }, sessionId);

  await cdp.send("Page.navigate", { url: `${site.origin}/` }, sessionId);
  await sleep(2000);
  await waitFor("document.querySelectorAll('#spec-checks li').length >= 8");
  await sleep(6000); // opening hold

  // 1. Triage the kettle.
  await scrollTo("#triage", "start", 900);
  await typeInto("#fault-text", "My kettle K-1200 stays cold and the switch clicks.");
  await sleep(400);
  await evaluate("document.querySelector('#triage-form').requestSubmit()");
  await waitFor("document.querySelector('#triage-result').hidden === false");
  await scrollTo("#triage-result", "start", 900);
  await sleep(6500);

  // 2. Book a slot and show the ticket.
  await evaluate(`(() => {
    const name = document.querySelector('#visitor-name');
    name.value = 'Sam';
    name.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await scrollTo("#schedule", "start", 900);
  await sleep(2400);
  await evaluate("[...document.querySelectorAll('.slot button')].find((b) => !b.disabled).click()");
  await waitFor("document.querySelectorAll('#ticket-list .ticket-row').length === 1");
  await scrollTo("#ticket-panel", "center", 1200);
  await sleep(6500);

  // 3. Stop-class referral.
  await scrollTo("#triage", "start", 900);
  await evaluate("document.querySelector('#fault-text').value = ''");
  await typeInto("#fault-text", "A microwave that sparks when I run it.");
  await sleep(300);
  await evaluate("document.querySelector('#triage-form').requestSubmit()");
  await waitFor("document.querySelector('#triage-result h3') && /microwave/i.test(document.querySelector('#triage-result h3').innerText)");
  await scrollTo("#triage-result", "start", 900);
  await sleep(6000);

  // 4. Assistant: grounded, keyless answer.
  await scrollTo("#assistant", "start", 1100);
  await typeInto("#chat-input", "My kettle K-1200 stays cold. What parts will I need?");
  await evaluate("document.querySelector('#chat-form').requestSubmit()");
  await waitFor("document.querySelector('#chat-send').disabled === false && document.querySelectorAll('.msg.assistant').length >= 2", 20000);
  await evaluate("document.querySelector('#chat').scrollTop = 0");
  await sleep(6000);

  // 5. Peer consent, then the co-op's answer from a second network.
  await typeInto("#chat-input", "TOA-SWITCH-2 is out of stock. Ask the Parts Co-op for a donor part for the Morningfield T4.");
  await evaluate("document.querySelector('#chat-form').requestSubmit()");
  await waitFor("document.querySelector('#consent-dialog').open === true", 15000);
  await sleep(4800); // read the consent card
  await evaluate("document.querySelector('#consent-dialog button[value=\\\"allow\\\"]').click()");
  await waitFor("document.querySelector('#chat-send').disabled === false && [...document.querySelectorAll('.msg.assistant')].pop().innerText.includes('TOA-SWITCH-2')", 20000);
  await evaluate(`(() => {
    const chat = document.querySelector('#chat');
    const last = [...document.querySelectorAll('.msg.assistant')].pop();
    chat.scrollTop = chat.scrollTop + last.getBoundingClientRect().top - chat.getBoundingClientRect().top - 4;
  })()`);
  await sleep(6500);

  // 6. Optional key settings and the in-page spec checks.
  await scrollTo("#settings", "start", 1100);
  await sleep(4500);
  await scrollTo("#spec", "center", 1100);
  await sleep(6000);
  await evaluate("window.scrollTo({ top: 0, behavior: 'smooth' })");
  await sleep(2200);

  await cdp.send("Page.stopScreencast", {}, sessionId);
  await sleep(300);
  socket.close();
  child.kill("SIGTERM");
  await site.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});

  if (frames.length < 10) throw new Error(`Only ${frames.length} screencast frames were captured.`);
  // Build an ffmpeg concat list that keeps the original timing.
  const lines = [];
  for (let i = 0; i < frames.length; i += 1) {
    const next = frames[i + 1]?.ts ?? frames[i].ts + 1.2;
    const duration = Math.min(Math.max(next - frames[i].ts, 0.02), 12);
    lines.push(`file '${frames[i].name.replace(/'/g, "'\\''")}'`, `duration ${duration.toFixed(3)}`);
  }
  lines.push(`file '${frames[frames.length - 1].name.replace(/'/g, "'\\''")}'`, "duration 1.000");
  const listPath = path.join(framesDir, "frames.txt");
  await writeFile(listPath, lines.join("\n") + "\n");
  const total = frames.reduce((sum, frame, i) => {
    const next = frames[i + 1]?.ts ?? frame.ts + 1.2;
    return sum + Math.min(Math.max(next - frame.ts, 0.02), 12);
  }, 1);

  await new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-vf", "fps=30,scale=1280:-2,format=yuv420p",
      "-c:v", "libx264", "-preset", "medium", "-crf", "22",
      "-movflags", "+faststart", output,
    ], { stdio: ["ignore", "inherit", "inherit"] });
    ff.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  console.log(`wrote demo.mp4 — ${frames.length} frames, ~${Math.round(total)}s, silent`);
  await rm(framesDir, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
