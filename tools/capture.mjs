#!/usr/bin/env node
/**
 * Drive the real page in headless Chromium over the DevTools protocol and save
 * the screenshots used in the README. No Puppeteer/Playwright dependency: the
 * browser ships with the protocol, and Node ships with WebSocket.
 *
 *   node tools/capture.mjs
 *
 * Binds its own static server on 127.0.0.1 (ephemeral port) and drives the
 * guided (keyless) planner, so the run needs no credentials and no network.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./static-server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "screenshots");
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
        if (message.error) waiter.reject(new Error(`${message.error.message}`));
        else waiter.resolve(message.result);
        return;
      }
      const key = `${message.sessionId || ""}:${message.method}`;
      for (const fn of this.listeners.get(key) || []) fn(message.params);
      for (const fn of this.listeners.get(`*:${message.method}`) || []) fn(message.params);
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

  once(method, timeoutMs = 15000, sessionId = "") {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`timeout waiting for ${method}`)); }, timeoutMs);
      const off = this.on(method, (params) => { clearTimeout(timer); off(); resolve(params); }, sessionId);
    });
  }
}

async function launch() {
  const profileDir = await import("node:fs/promises").then((fs) => fs.mkdtemp(path.join(tmpdir(), "benchlight-chrome-")));
  const child = spawn(chrome, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--hide-scrollbars",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--window-size=1440,1200",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`Chromium did not expose DevTools.\n${buffer}`)), 20000);
    child.stderr.on("data", (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chromium exited early (${code}).\n${buffer}`)); });
  });
  return { child, wsUrl, profileDir };
}

async function main() {
  await mkdir(outDir, { recursive: true });
  const site = await startServer({ root, port: 0 });
  const { child, wsUrl, profileDir } = await launch();
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const cdp = new CDP(socket);
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

  const consoleErrors = [];
  cdp.on("Runtime.exceptionThrown", (params) => {
    consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
  }, sessionId);
  cdp.on("Runtime.consoleAPICalled", (params) => {
    if (params.type === "error") consoleErrors.push(params.args.map((a) => a.value || a.description || "").join(" "));
  }, sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false,
  }, sessionId);

  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  };

  const shot = async (name, clip) => {
    const params = { format: "png", captureBeyondViewport: true };
    if (clip) params.clip = { ...clip, scale: 1 };
    const { data } = await cdp.send("Page.captureScreenshot", params, sessionId);
    await writeFile(path.join(outDir, name), Buffer.from(data, "base64"));
    console.log(`wrote screenshots/${name}`);
  };

  const fullPage = async (name) => {
    const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
    const size = metrics.cssContentSize || metrics.contentSize;
    await shot(name, { x: 0, y: 0, width: size.width, height: Math.min(size.height, 4000) });
  };

  /**
   * Screenshot one element (with a little air around it), or the whole viewport
   * when no selector is given. Scroll first so fixed dialogs and sticky cards
   * are composited where the visitor sees them.
   */
  const viewportShot = async (name, selector) => {
    if (!selector) {
      await sleep(300);
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
      await writeFile(path.join(outDir, name), Buffer.from(data, "base64"));
      console.log(`wrote screenshots/${name}`);
      return;
    }
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center", behavior: "instant" })`);
    await sleep(500);
    const clip = await evaluate(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return {
        x: Math.max(0, r.left + window.scrollX - 16),
        y: Math.max(0, r.top + window.scrollY - 16),
        width: r.width + 32,
        height: r.height + 32,
      };
    })()`);
    await shot(name, clip);
  };

  /** Put the start of the last assistant answer at the top of the chat scroller. */
  const showLastAnswer = async () => {
    await evaluate(`(() => {
      const chat = document.querySelector('#chat');
      const last = [...document.querySelectorAll('.msg.assistant')].pop();
      if (!chat || !last) return;
      const delta = last.getBoundingClientRect().top - chat.getBoundingClientRect().top;
      chat.scrollTop = Math.max(0, chat.scrollTop + delta - 6);
    })()`);
  };

  const waitFor = async (expression, timeoutMs = 15000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(120);
    }
    throw new Error(`Timeout: ${expression}`);
  };

  await cdp.send("Page.navigate", { url: `${site.origin}/` }, sessionId);
  await sleep(1800);
  await waitFor("document.querySelectorAll('#spec-checks li').length >= 8");
  // The page opts into smooth scrolling for people; screenshots want instant.
  await evaluate("document.documentElement.style.scrollBehavior = 'auto'");
  await fullPage("01-home.png");

  // ---- triage a safe/caution item ------------------------------------
  await evaluate(`(() => {
    const el = document.querySelector('#fault-text');
    el.value = 'My kettle K-1200 stays cold and the switch clicks.';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#triage-form').requestSubmit();
  })()`);
  await waitFor("document.querySelector('#triage-result').hidden === false && document.querySelector('#triage-result h3')");
  await sleep(300);
  await fullPage("02-triage-kettle.png");

  // Chrome paints position:sticky headers at the clip origin when capturing
  // beyond the viewport. Hide the site header for the element close-ups.
  await evaluate("document.querySelector('.topbar').style.display = 'none'");

  // ---- assistant: keyless grounded answer ----------------------------
  await evaluate(`(() => {
    const el = document.querySelector('#chat-input');
    el.value = 'My kettle K-1200 stays cold. What parts will I need?';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#chat-form').requestSubmit();
  })()`);
  await waitFor("document.querySelector('#chat-send').disabled === false && document.querySelectorAll('.msg.assistant').length >= 2");
  await sleep(400);
  const assistantText = await evaluate("[...document.querySelectorAll('.msg.assistant')].pop().innerText");
  if (!/Kettle stays cold/.test(assistantText) || !/KET-ELEM-1500/.test(assistantText)) {
    throw new Error(`Assistant answer was not grounded: ${assistantText.slice(0, 300)}`);
  }
  await evaluate("document.querySelector('#chat').style.maxHeight = 'none'");
  await showLastAnswer();
  await viewportShot("04-assistant-answer.png", "#assistant");
  await evaluate("document.querySelector('#chat').style.maxHeight = ''");

  // ---- book the bench, render the ticket -----------------------------
  await evaluate(`(() => {
    document.querySelector('#visitor-name').value = 'Sam';
    document.querySelector('#visitor-name').dispatchEvent(new Event('change', { bubbles: true }));
    const btn = [...document.querySelectorAll('.slot button')].find((b) => !b.disabled);
    btn.click();
  })()`);
  await waitFor("document.querySelectorAll('#ticket-list .ticket-row').length === 1");
  await sleep(500);
  await viewportShot("05-ticket.png", "#ticket-panel");
  await fullPage("03-booked-schedule.png");

  // ---- stop-class referral -------------------------------------------
  await evaluate(`(() => {
    const el = document.querySelector('#fault-text');
    el.value = 'A microwave that sparks when I run it.';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#triage-form').requestSubmit();
  })()`);
  await waitFor("document.querySelector('#triage-result h3') && /microwave/i.test(document.querySelector('#triage-result h3').innerText)");
  await sleep(300);
  await viewportShot("06-stop-referral.png", "#triage-result");

  // ---- peer consent dialog and co-op answer --------------------------
  await evaluate(`(() => {
    // The toaster latch switch is the shelf's out-of-stock line, so the donor
    // lookup is genuinely needed rather than decorative.
    const el = document.querySelector('#fault-text');
    el.value = "The toaster won't heat and the lever sticks. Is TOA-SWITCH-2 in stock?";
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#triage-form').requestSubmit();
  })()`);
  await waitFor("document.querySelector('#triage-result h3') && /toaster/i.test(document.querySelector('#triage-result h3').innerText)");
  await evaluate(`(() => {
    const el = document.querySelector('#chat-input');
    el.value = 'TOA-SWITCH-2 is out of stock. Ask the Parts Co-op for a donor part for the Morningfield T4.';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`document.querySelector('#chat-form').requestSubmit()`);
  await waitFor("document.querySelector('#consent-dialog').open === true");
  await sleep(300);
  await viewportShot("07-peer-consent.png");
  await evaluate(`document.querySelector('#consent-dialog button[value="allow"]').click()`);
  await waitFor("document.querySelector('#chat-send').disabled === false && [...document.querySelectorAll('.msg.assistant')].pop().innerText.includes('TOA-SWITCH-2')", 20000);
  await sleep(400);
  const coopText = await evaluate("[...document.querySelectorAll('.msg.assistant')].pop().innerText");
  if (!/partner|co-op/i.test(coopText)) throw new Error(`Co-op answer missing the partner: ${coopText.slice(0, 300)}`);
  await evaluate("document.querySelector('#chat').style.maxHeight = 'none'");
  await showLastAnswer();
  await viewportShot("08-assistant-coop.png", "#assistant");
  await evaluate("document.querySelector('#chat').style.maxHeight = ''");

  // ---- spec panel + mobile -------------------------------------------
  await viewportShot("09-spec-checks.png", "#spec");

  await evaluate("document.querySelector('.topbar').style.display = ''");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  }, sessionId);
  await evaluate("window.scrollTo(0, 0)");
  await sleep(500);
  await shot("10-mobile.png", { x: 0, y: 0, width: 390, height: 844 });

  if (consoleErrors.length) {
    console.error("Console errors:\n" + consoleErrors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("no console errors");
  }
  socket.close();
  child.kill("SIGTERM");
  await site.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
