/**
 * SPIKE (browser-spike-ego): the demo app with the right panel's external-browser mirror on, served where the
 * owner can open it. The desktop bridge is an empty stand-in (no built-in tabs), so the panel shows only the mirror.
 * Run: bun scripts/browser-mirror-demo.ts <build dir> <host> <port> <hub ws url>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDemoApp } from "./demo-build.ts";
import { DEMO_PREFIX } from "./demo-server.ts";

const [dir, host, port, hub] = process.argv.slice(2);
if (!dir || !host || !port || !hub) throw new Error("usage: browser-mirror-demo.ts <build dir> <host> <port> <hub ws url>");

await buildDemoApp(dir);
const bridge = `
localStorage.setItem("ovis:settings", JSON.stringify({ language: "ko", theme: "light", builtInBrowser: true }));
localStorage.setItem("ovis:browser-mirror", ${JSON.stringify(hub)});
window.ovisBrowser = {
  current: async () => ({ tabs: [] }), onChange: () => () => {}, open: async () => 0, show: () => {}, hide: () => {},
  freeze: async () => null, close: () => {}, navigate: async () => false, go: () => {}, hold: () => {},
};`;
const index = join(dir, "index.html");
writeFileSync(index, readFileSync(index, "utf8").replace(/<script type="module"/, () => `<script>${bridge}</script><script src="./demo-transport.js"></script>\n    <script type="module"`));

const server = Bun.serve({ hostname: host, port: Number(port), async fetch(request) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith(DEMO_PREFIX)) return Response.redirect(DEMO_PREFIX, 302);
  const file = decodeURIComponent(path.slice(DEMO_PREFIX.length)) || "index.html";
  if (file.split("/").includes("..")) return new Response("bad path", { status: 400 });
  const body = Bun.file(join(dir, file.endsWith("/") ? `${file}index.html` : file));
  return (await body.exists()) ? new Response(body) : new Response("not found", { status: 404 });
} });
console.log(`demo on http://${server.hostname}:${server.port}${DEMO_PREFIX}`);
