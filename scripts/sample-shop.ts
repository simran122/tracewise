/**
 * Runs the sample-shop fixture for browser runs (Claude in Chrome): the web app on http://localhost:5180 and its API
 * on http://localhost:3010. The page shows the planted bug: the cart total crashes on null.toFixed.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_PORT = 5180;
const API_PORT = 3010;
const FIXTURE = fileURLToPath(new URL("../test/fixtures/sample-shop", import.meta.url));
const WEB_ROOT = resolve(FIXTURE, "shop-web");

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const web = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${WEB_PORT}`);
  if (url.pathname.startsWith("/api/")) {
    // Same origin for the page, like a dev server's proxy.
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const upstream = await fetch(`http://localhost:${API_PORT}${url.pathname}`, {
        method: req.method ?? "GET",
        headers: { "content-type": req.headers["content-type"] ?? "application/json" },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    })().catch(() => res.writeHead(502).end());
    return;
  }
  const file = normalize(join(WEB_ROOT, url.pathname === "/" ? "index.html" : url.pathname));
  const type = TYPES[extname(file)];
  if (!file.startsWith(WEB_ROOT + sep) || !type) {
    res.writeHead(404).end();
    return;
  }
  readFile(file)
    .then((body) => res.writeHead(200, { "content-type": type }).end(body))
    .catch(() => res.writeHead(404).end());
});

// The API runs as its own process, like a real backend.
const api = spawn(process.execPath, [join(FIXTURE, "shop-api/src/server.js")], {
  env: { PATH: process.env["PATH"] ?? "", PORT: String(API_PORT) },
  stdio: "inherit",
});
const stop = (): void => {
  api.kill();
  web.close();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
web.listen(WEB_PORT, "127.0.0.1", () => {
  console.error(`Sample shop: http://localhost:${WEB_PORT} (API http://localhost:${API_PORT}). Ctrl+C to stop.`);
});
