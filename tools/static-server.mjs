#!/usr/bin/env node
/**
 * A small static file server for local checks, screenshots and the two-origin
 * peer demo. It binds 127.0.0.1 only and serves one directory read-only.
 *
 *   node tools/static-server.mjs --root . --port 8080
 *   node tools/static-server.mjs --root . --port 8081 --peer
 */
import http from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".hocon": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
};

const args = process.argv.slice(2);
const get = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const port = Number(get("port", 8080));
const root = path.resolve(get("root", path.dirname(fileURLToPath(import.meta.url)) + "/.."));
const peerMode = args.includes("--peer");

/**
 * @param {string} rootDir
 * @returns {http.RequestListener}
 */
export function createStaticHandler(rootDir) {
  const base = path.resolve(rootDir);
  return async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let filePath = path.join(base, decodeURIComponent(url.pathname));
      if (!filePath.startsWith(base + path.sep) && filePath !== base) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      let info = await stat(filePath).catch(() => null);
      if (info?.isDirectory()) {
        filePath = path.join(filePath, "index.html");
        info = await stat(filePath).catch(() => null);
      }
      if (!info) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      const headers = {
        "content-type": TYPES[path.extname(filePath)] || "application/octet-stream",
        "content-length": info.size,
        "cache-control": "no-store",
        // The peer demo is a genuinely separate origin in the two-server run.
        "access-control-allow-origin": "*",
        "x-content-type-options": "nosniff",
      };
      if (peerMode) headers["access-control-allow-origin"] = "*";
      res.writeHead(200, headers);
      if (req.method === "HEAD") return res.end();
      createReadStream(filePath).pipe(res);
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain" }).end(String(error?.message || error));
    }
  };
}

/**
 * @param {{root?: string, port?: number, host?: string}} [options]
 * @returns {Promise<{server: http.Server, origin: string, close: () => Promise<void>}>}
 */
export async function startServer({ root: rootDir = root, port: wantedPort = port, host = "127.0.0.1" } = {}) {
  const server = http.createServer(createStaticHandler(rootDir));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(wantedPort, host, resolve);
  });
  const address = server.address();
  const origin = `http://${host}:${address.port}`;
  return {
    server,
    origin,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        // Do not wait for idle keep-alive sockets in tests and scripts.
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = await startServer({ root, port });
  console.log(`serving ${root} at ${started.origin}${peerMode ? " (peer mode)" : ""}`);
}
