/**
 * SPIKE (browser-spike-ego): the hub between external browsers and the right panel's mirror.
 * Run: bun server/browser-mirror.ts --host <tailscale ip> --port <port> [--cdp chrome=http://127.0.0.1:9333] [--pause-pid-file <file>]
 * Panels connect to /mirror/view; an ego relay connects to /mirror/source. With --pause-pid-file, taking control
 * stops the agent process named there (SIGSTOP) and handing back resumes it (SIGCONT).
 */
import { readFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { cdpInput, type MirrorFromSource, type MirrorFromViewer, type MirrorSource, type MirrorTab, type MirrorToViewer } from "../shared/browser-mirror.ts";

interface Source extends MirrorSource {
  tabs: MirrorTab[];
  held: boolean;
  deliver(message: MirrorFromViewer): void;
}

type Peer = { role: "view" } | { role: "source"; id: string };

export function startMirrorHub({ host, port, cdp, pausePidFile }: { host: string; port: number; cdp: Record<string, string>; pausePidFile: string | null }) {
  const sources = new Map<string, Source>();
  const viewers = new Set<ServerWebSocket<Peer>>();
  const toViewers = (message: MirrorToViewer) => { const text = JSON.stringify(message); for (const viewer of viewers) viewer.send(text); };
  const listSources = () => toViewers({ type: "sources", sources: [...sources.values()].map(({ id, kind, name }) => ({ id, kind, name })) });
  const pauseAgent = (held: boolean) => {
    if (pausePidFile === null) return null;
    const pid = Number(readFileSync(pausePidFile, "utf8").trim());
    // 0 or a negative pid would signal a whole process group, the hub's own among them
    if (!Number.isInteger(pid) || pid <= 0) return "no agent process to pause";
    try { process.kill(pid, held ? "SIGSTOP" : "SIGCONT"); return held ? `agent ${pid} paused` : `agent ${pid} resumed`; } catch (error) { return `agent ${pid}: ${(error as Error).message}`; }
  };

  for (const [name, base] of Object.entries(cdp)) { const source = cdpSource(name, base, toViewers); sources.set(source.id, source); }

  const server = Bun.serve<Peer>({
    hostname: host,
    port,
    fetch(request, bun) {
      const { pathname } = new URL(request.url);
      if (pathname === "/mirror/view") return bun.upgrade(request, { data: { role: "view" } }) ? undefined : new Response("upgrade", { status: 400 });
      if (pathname === "/mirror/source") return bun.upgrade(request, { data: { role: "source", id: "" } }) ? undefined : new Response("upgrade", { status: 400 });
      return new Response("not found", { status: 404 });
    },
    websocket: {
      perMessageDeflate: false,
      open(ws) {
        if (ws.data.role !== "view") return;
        viewers.add(ws);
        ws.send(JSON.stringify({ type: "sources", sources: [...sources.values()].map(({ id, kind, name }) => ({ id, kind, name })) } satisfies MirrorToViewer));
        for (const source of sources.values()) ws.send(JSON.stringify({ type: "tabs", source: source.id, tabs: source.tabs } satisfies MirrorToViewer));
      },
      message(ws, raw) {
        const data = ws.data;
        if (data.role === "view") {
          const message = JSON.parse(String(raw)) as MirrorFromViewer;
          const source = sources.get(message.source);
          if (source === undefined) return;
          if (message.type === "control") {
            source.held = message.held;
            const note = pauseAgent(message.held);
            toViewers({ type: "control", source: source.id, held: message.held, note });
          }
          source.deliver(message);
          return;
        }
        const message = JSON.parse(String(raw)) as MirrorFromSource;
        if (message.type === "hello") {
          data.id = `${message.kind}:${message.name}`;
          sources.set(data.id, { id: data.id, kind: message.kind, name: message.name, tabs: [], held: false, deliver: (out) => ws.send(JSON.stringify(out)) });
          listSources();
          return;
        }
        const source = sources.get(data.id);
        if (source === undefined) return;
        if (message.type === "tabs") source.tabs = message.tabs;
        toViewers({ ...message, source: source.id } as MirrorToViewer);
      },
      close(ws) {
        if (ws.data.role === "view") { viewers.delete(ws); return; }
        sources.delete(ws.data.id);
        listSources();
      },
    },
  });
  return server;
}

interface CdpTarget { id: string; type: string; title: string; url: string; webSocketDebuggerUrl?: string }

/** Chrome on --remote-debugging-port: the hub lists its pages and screencasts the watched one itself */
function cdpSource(name: string, base: string, toViewers: (message: MirrorToViewer) => void): Source {
  const id = `cdp:${name}`;
  let socket: WebSocket | null = null;
  let next = 1;
  // Chrome leaves webSocketDebuggerUrl out of /json/list while a client is attached, so it is kept from the last time it was listed
  const debuggerUrls = new Map<string, string>();
  const call = (method: string, params: Record<string, unknown> = {}) => socket?.send(JSON.stringify({ id: next++, method, params }));
  const source: Source = {
    id, kind: "cdp", name, tabs: [], held: false,
    deliver(message) {
      if (message.type === "input") {
        const { method, params } = cdpInput(message.input);
        call(method, params);
        return;
      }
      if (message.type !== "watch") return;
      socket?.close();
      const listed = debuggerUrls.get(message.tab);
      if (listed === undefined) return;
      const url = new URL(listed);
      url.host = new URL(base).host;
      const opened = new WebSocket(url.href);
      socket = opened;
      opened.onopen = () => call("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: message.maxWidth, maxHeight: 2000, everyNthFrame: 1 });
      opened.onmessage = (event) => {
        const reply = JSON.parse(String(event.data)) as { method?: string; params?: { data: string; sessionId: number; metadata: { timestamp: number; deviceWidth: number; deviceHeight: number } } };
        if (reply.method !== "Page.screencastFrame" || reply.params === undefined || socket !== opened) return;
        const { data, sessionId, metadata } = reply.params;
        call("Page.screencastFrameAck", { sessionId });
        toViewers({ type: "frame", source: id, tab: message.tab, data, at: metadata.timestamp * 1000, width: metadata.deviceWidth, height: metadata.deviceHeight });
      };
    },
  };
  const refresh = () => void fetch(`${base}/json/list`).then((response) => response.json() as Promise<CdpTarget[]>).then((targets) => {
    for (const target of targets) if (target.webSocketDebuggerUrl !== undefined) debuggerUrls.set(target.id, target.webSocketDebuggerUrl);
    source.tabs = targets.filter((target) => target.type === "page").map((target) => ({ id: target.id, title: target.title, url: target.url, owner: null }));
    toViewers({ type: "tabs", source: id, tabs: source.tabs });
  }).catch(() => {});
  refresh();
  setInterval(refresh, 2000);
  return source;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => { const at = args.indexOf(flag); return at === -1 ? null : args[at + 1] ?? null; };
  const cdp: Record<string, string> = {};
  args.forEach((arg, at) => { if (arg === "--cdp") { const [name, url] = (args[at + 1] ?? "").split("="); if (name && url) cdp[name] = url; } });
  const server = startMirrorHub({ host: value("--host") ?? "127.0.0.1", port: Number(value("--port") ?? 0), cdp, pausePidFile: value("--pause-pid-file") });
  console.log(`mirror hub on ws://${server.hostname}:${server.port}`);
}
