import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act } from "react";

import { DEFAULT_KEY_BAR_ITEMS, type KeyBarItem } from "../lib/keyBar.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { loadSettings, SettingsProvider } from "../lib/settings.ts";
import { KeyBarEditor } from "./KeyBarEditor.tsx";

const F5: KeyBarItem = { type: "key", key: "F5" };
const STATUS: KeyBarItem = { type: "text", text: "git status", enter: true };

describe("the key bar editor", () => {
  let page: Page;
  // the real key bar the editor draws watches its own size, a frame at a time
  const BAR_GLOBALS = ["ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  let kept: Map<string, PropertyDescriptor | undefined>;
  beforeEach(async () => {
    page = openPage();
    kept = new Map(BAR_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: page.window.ResizeObserver });
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: page.window.requestAnimationFrame.bind(page.window) });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: page.window.cancelAnimationFrame.bind(page.window) });
    await page.render(<SettingsProvider><KeyBarEditor /></SettingsProvider>);
  });
  afterEach(async () => {
    await page.close();
    for (const [name, descriptor] of kept) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const chip = (name: string) => page.one<HTMLButtonElement>(`[data-palette-key][aria-label="${name}"]`);
  const barKey = (dataKey: string) => page.one<HTMLButtonElement>(`.key-bar-editor-phone [data-key="${dataKey}"]`);
  const tool = (name: string) => page.one<HTMLButtonElement>(`.key-bar-editor-tools button[aria-label="${name}"]`);
  const press = (button: HTMLElement) => act(async () => button.click());
  const type = (key: HTMLElement, name: string, shiftKey = false) => act(async () => {
    key.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }) as unknown as Event);
  });
  const status = () => page.one(".key-bar-editor-status").textContent;
  const saved = () => loadSettings().keyBarItems;

  it("puts a tapped palette key at the end of the bar and saves it", async () => {
    await press(chip("F5"));
    expect(saved()).toEqual([...DEFAULT_KEY_BAR_ITEMS, F5]);
    expect(chip("F5").getAttribute("aria-pressed")).toBe("true");
  });

  it("takes a key off the bar when its palette key is tapped again", async () => {
    await press(chip("Escape"));
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS.slice(1));
    expect(chip("Escape").getAttribute("aria-pressed")).toBe("false");
  });

  it("says why the keyboard key and Paste stay where they are, and changes nothing", async () => {
    await press(barKey("keyboard"));
    expect(status()).toBe("The mic and the keyboard key stay at the right end.");
    await press(barKey("paste"));
    expect(status()).toBe("This button keeps its own place on the bar.");
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS);
  });

  it("types nothing and opens no panel when a key of the bar is pressed: the press picks the key", async () => {
    await press(barKey("panel:history"));
    expect(document.querySelector(".key-panel")).toBeNull();
    expect(status()).toBe(`History · ${DEFAULT_KEY_BAR_ITEMS.length}/${DEFAULT_KEY_BAR_ITEMS.length}`);
    expect(barKey("panel:history").classList.contains("is-picked")).toBe(true);
  });

  it("moves the picked key with the tool buttons, and stops at the bar's end", async () => {
    await press(barKey("Tab"));
    await press(tool("Move Tab left"));
    expect(saved().slice(0, 2)).toEqual([DEFAULT_KEY_BAR_ITEMS[1]!, DEFAULT_KEY_BAR_ITEMS[0]!]);
    expect(tool("Move Tab left").getAttribute("aria-disabled")).toBe("true");
    await press(tool("Move Tab left"));
    expect(saved().slice(0, 2)).toEqual([DEFAULT_KEY_BAR_ITEMS[1]!, DEFAULT_KEY_BAR_ITEMS[0]!]);
  });

  it("moves a bar key with Shift and an arrow, keeping the focus on it, and takes it off with Delete", async () => {
    await act(async () => barKey("Tab").focus());
    await type(barKey("Tab"), "ArrowRight", true);
    expect(saved().slice(0, 3)).toEqual([DEFAULT_KEY_BAR_ITEMS[0]!, DEFAULT_KEY_BAR_ITEMS[2]!, DEFAULT_KEY_BAR_ITEMS[1]!]);
    expect(document.activeElement).toBe(barKey("Tab"));
    await type(barKey("Tab"), "Delete");
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS.filter((_, index) => index !== 1));
    expect(document.activeElement).toBe(barKey("Control"));
  });

  it("undoes the last change, and the reset before it", async () => {
    await press(chip("F5"));
    await press(tool("Restore defaults"));
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS);
    await press(tool("Undo"));
    expect(saved()).toEqual([...DEFAULT_KEY_BAR_ITEMS, F5]);
    await press(tool("Undo"));
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS);
    expect(tool("Undo").getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps a new key of the person's own in My keys after it leaves the bar, until it is deleted", async () => {
    await press(page.one(".key-bar-editor-new"));
    await page.type(page.container.querySelector<HTMLInputElement>(".key-bar-new-key input")!, "git status");
    await press(page.one('.key-bar-new-key button[type="submit"]'));
    expect(saved().at(-1)).toEqual(STATUS);

    await press(chip("git status"));
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS);
    expect(loadSettings().keyBarOwnKeys).toEqual([STATUS]);
    expect(chip("git status").getAttribute("aria-pressed")).toBe("false");

    await press(page.one(".key-bar-editor-forget"));
    expect(loadSettings().keyBarOwnKeys).toEqual([]);
    expect(page.container.querySelectorAll(".key-bar-editor-own")).toHaveLength(0);
  });
});
