/**
 * SPIKE (browser-spike-ego): the wire between an external browser and the right panel's mirror.
 *
 * A source is one external browser: Chrome reached on its --remote-debugging-port (the hub speaks
 * CDP to it), or ego lite, which opens no port, so a relay run by `ego-browser nodejs` next to it
 * pushes its frames to the hub and takes the panel's input back. The panel only speaks this file.
 */

export type MirrorSourceKind = "ego" | "cdp";

export interface MirrorSource {
  id: string;
  kind: MirrorSourceKind;
  name: string;
}

export interface MirrorTab {
  id: string;
  title: string;
  url: string;
  /** who drives it, when the source knows (an ego task space's name) */
  owner: string | null;
}

export type MirrorInput =
  | { kind: "mouse"; type: "mousePressed" | "mouseReleased" | "mouseMoved"; x: number; y: number; button: "left" | "right" | "none"; clickCount: number }
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: "key"; type: "keyDown" | "keyUp"; key: string; code: string; text: string; modifiers: number };

/** hub -> panel */
export type MirrorToViewer =
  | { type: "sources"; sources: MirrorSource[] }
  | { type: "tabs"; source: string; tabs: MirrorTab[] }
  /** data: base64 JPEG; at: when the browser drew it (ms, the browser machine's clock); width/height: the page's CSS size */
  | { type: "frame"; source: string; tab: string; data: string; at: number; width: number; height: number }
  | { type: "control"; source: string; held: boolean; note: string | null };

/** panel -> hub -> source */
export type MirrorFromViewer =
  | { type: "watch"; source: string; tab: string; maxWidth: number }
  | { type: "input"; source: string; input: MirrorInput }
  | { type: "control"; source: string; held: boolean };

/** a pushing source (the ego relay) -> hub; the hub stamps `source` */
export type MirrorFromSource =
  | { type: "hello"; kind: MirrorSourceKind; name: string }
  | { type: "tabs"; tabs: MirrorTab[] }
  | { type: "frame"; tab: string; data: string; at: number; width: number; height: number }
  | { type: "control"; held: boolean; note: string | null };

const KEY_CODES: Record<string, number> = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, " ": 32 };

/** the CDP command that replays one panel input in the page */
export function cdpInput(input: MirrorInput): { method: string; params: Record<string, unknown> } {
  switch (input.kind) {
    case "mouse":
      return { method: "Input.dispatchMouseEvent", params: { type: input.type, x: input.x, y: input.y, button: input.button, buttons: input.type === "mousePressed" ? 1 : 0, clickCount: input.clickCount } };
    case "wheel":
      return { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY } };
    case "key": {
      const vk = KEY_CODES[input.key] ?? (input.key.length === 1 ? input.key.toUpperCase().charCodeAt(0) : 0);
      const text = input.type === "keyDown" ? input.text : "";
      return { method: "Input.dispatchKeyEvent", params: { type: input.type === "keyDown" && text === "" ? "rawKeyDown" : input.type, key: input.key, code: input.code, text, unmodifiedText: text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: input.modifiers } };
    }
  }
}
