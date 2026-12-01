import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from "react";
import { Hand, MonitorSmartphone } from "lucide-react";

import "./ExternalBrowserMirror.css";

import { useT } from "../lib/i18n.ts";
import type { MirrorFromViewer, MirrorInput, MirrorSource, MirrorTab, MirrorToViewer } from "../../shared/browser-mirror.ts";

/** SPIKE (browser-spike-ego): the hub's address (ws://host:port) in localStorage turns the mirror on */
export const MIRROR_HUB_KEY = "ovis:browser-mirror";

const WATCH_WIDTH = 1280;

interface Watching { source: string; tab: string }

/**
 * An external browser's tab (ego lite, or Chrome on its debugging port) drawn live in the right panel from
 * the hub's screencast frames; taking control replays the person's clicks, keys and wheel in that tab.
 */
export function ExternalBrowserMirror({ hub }: { hub: string }) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const size = useRef({ width: 1, height: 1 });
  const watchingRef = useRef<Watching | null>(null);
  const [sources, setSources] = useState<MirrorSource[]>([]);
  const [tabs, setTabs] = useState<Record<string, MirrorTab[]>>({});
  const [watching, setWatching] = useState<Watching | null>(null);
  const [held, setHeld] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [stats, setStats] = useState({ fps: 0, delay: 0 });

  const send = (message: MirrorFromViewer) => { if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message)); };
  const watch = (next: Watching) => {
    watchingRef.current = next;
    setWatching(next);
    send({ type: "watch", source: next.source, tab: next.tab, maxWidth: WATCH_WIDTH });
  };

  useEffect(() => {
    const ws = new WebSocket(`${hub}/mirror/view`);
    socket.current = ws;
    let frames = 0;
    let delays: number[] = [];
    const tick = setInterval(() => {
      const sorted = [...delays].sort((a, b) => a - b);
      setStats({ fps: frames, delay: sorted.length === 0 ? 0 : Math.round(sorted[sorted.length >> 1]!) });
      frames = 0;
      delays = [];
    }, 1000);
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as MirrorToViewer;
      if (message.type === "sources") setSources(message.sources);
      else if (message.type === "tabs") {
        setTabs((all) => ({ ...all, [message.source]: message.tabs }));
        const first = message.tabs[0];
        if (watchingRef.current === null && first !== undefined) watch({ source: message.source, tab: first.id });
      } else if (message.type === "control") {
        if (message.source === watchingRef.current?.source) { setHeld(message.held); setNote(message.note); }
      } else if (message.type === "frame") {
        const current = watchingRef.current;
        if (current === null || current.source !== message.source || current.tab !== message.tab) return;
        frames++;
        delays.push(Date.now() - message.at);
        size.current = { width: message.width, height: message.height };
        const bytes = Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0));
        void createImageBitmap(new Blob([bytes], { type: "image/jpeg" })).then((image) => {
          const node = canvas.current;
          if (node === null) return;
          if (node.width !== image.width || node.height !== image.height) { node.width = image.width; node.height = image.height; }
          node.getContext("2d")?.drawImage(image, 0, 0);
          image.close();
        });
      }
    };
    return () => { clearInterval(tick); ws.close(); socket.current = null; };
  }, [hub]);

  const input = (next: MirrorInput) => { if (held && watching !== null) send({ type: "input", source: watching.source, input: next }); };
  const point = (event: MouseEvent<HTMLCanvasElement> | WheelEvent<HTMLCanvasElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) / box.width * size.current.width, y: (event.clientY - box.top) / box.height * size.current.height };
  };
  const mouse = (type: "mousePressed" | "mouseReleased" | "mouseMoved") => (event: MouseEvent<HTMLCanvasElement>) => {
    if (type === "mousePressed") event.currentTarget.focus();
    input({ kind: "mouse", type, ...point(event), button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  };
  const key = (type: "keyDown" | "keyUp") => (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (!held) return;
    event.preventDefault();
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
    input({ kind: "key", type, key: event.key, code: event.code, text: event.key.length === 1 ? event.key : event.key === "Enter" ? "\r" : "", modifiers });
  };
  const control = (next: boolean) => { if (watching !== null) send({ type: "control", source: watching.source, held: next }); };

  const options = sources.flatMap((source) => (tabs[source.id] ?? []).map((tab) => ({ source, tab })));
  const value = watching === null ? "" : `${watching.source}\n${watching.tab}`;
  return (
    <section className={`browser-side-section browser-mirror${held ? " is-held" : ""}`} aria-labelledby="browser-mirror-heading" data-fps={stats.fps} data-delay={stats.delay}>
      <h2 className="browser-side-heading" id="browser-mirror-heading"><span>{t("External browser")}</span><span className="browser-side-count">{options.length}</span></h2>
      {options.length === 0
        ? <p className="browser-side-empty">{t("Waiting for a browser…")}</p>
        : <>
          <select className="browser-mirror-pick" aria-label={t("External browser")} value={value} onChange={(event) => { const [source, tab] = event.target.value.split("\n"); if (source && tab) watch({ source, tab }); }}>
            {options.map(({ source, tab }) => <option key={`${source.id}\n${tab.id}`} value={`${source.id}\n${tab.id}`}>{`${source.kind === "ego" ? "ego" : source.name} · ${tab.title || tab.url}`}</option>)}
          </select>
          <canvas ref={canvas} className="browser-mirror-screen" tabIndex={0} aria-label={t("External browser")}
            onMouseDown={mouse("mousePressed")} onMouseUp={mouse("mouseReleased")} onMouseMove={held ? mouse("mouseMoved") : undefined}
            onWheel={(event) => input({ kind: "wheel", ...point(event), deltaX: event.deltaX, deltaY: event.deltaY })}
            onKeyDown={key("keyDown")} onKeyUp={key("keyUp")} />
          <div className="browser-mirror-foot">
            <span className="browser-mirror-stats"><MonitorSmartphone aria-hidden="true" />{`${stats.fps} fps · ${stats.delay} ms`}</span>
            <button type="button" className={`browser-mirror-control${held ? " is-held" : ""}`} onClick={() => control(!held)}>
              <Hand aria-hidden="true" />{held ? t("Hand back") : t("Take control")}
            </button>
          </div>
          {note !== null && <p className="browser-side-empty">{note}</p>}
        </>}
    </section>
  );
}
