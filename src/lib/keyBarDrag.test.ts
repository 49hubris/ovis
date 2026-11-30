import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { watchKeyDrag, type LiftableKey } from "./keyBarDrag.ts";
import { openPage, type Page } from "./page.fixture.ts";

describe("a mouse on a key of the bar the editor draws", () => {
  let page: Page;
  let row: HTMLElement;
  let key: HTMLElement;
  let lifted: string[];
  let clicks: number;
  let stop: () => void;
  // the drag reads the page's own Element and frames, which the test page keeps on its window
  const PAGE_GLOBALS = ["Element", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  let kept: Map<string, PropertyDescriptor | undefined>;

  /** the row, `shown` wide over keys that take `keys` in all, and the drag watched on it */
  const watch = (shown: number, keys: number): void => {
    Object.defineProperties(row, { clientWidth: { configurable: true, value: shown }, scrollWidth: { configurable: true, value: keys } });
    stop = watchKeyDrag(page.container, {
      keyAt: (target): LiftableKey | null => target === key ? { id: "Tab", element: key, swipes: row } : null,
      onLift: ({ id }) => { lifted.push(id); },
      onMove: () => {},
      onDrop: () => {},
      onCancel: () => {},
    });
  };
  const pointer = (type: string, x: number, y: number): void => {
    key.dispatchEvent(new page.window.PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true }) as unknown as Event);
  };

  beforeEach(() => {
    page = openPage();
    kept = new Map(PAGE_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    Object.defineProperty(globalThis, "Element", { configurable: true, value: page.window.Element });
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: page.window.requestAnimationFrame.bind(page.window) });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: page.window.cancelAnimationFrame.bind(page.window) });
    row = document.createElement("div");
    key = document.createElement("button");
    row.append(key);
    page.container.append(row);
    lifted = [];
    clicks = 0;
    key.addEventListener("click", () => { clicks++; });
  });
  afterEach(async () => {
    stop();
    await page.close();
    for (const [name, descriptor] of kept) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  it("scrolls a row that runs past its end with a sideways drag, lifts no key, and its release is no click", () => {
    watch(300, 600);
    row.scrollLeft = 40;
    pointer("pointerdown", 200, 20);
    pointer("pointermove", 170, 21);
    expect(row.scrollLeft).toBe(70);
    pointer("pointermove", 120, 60);
    expect(row.scrollLeft).toBe(120);
    expect(lifted).toEqual([]);
    pointer("pointerup", 120, 60);
    key.click();
    expect(clicks).toBe(0);
  });

  it("lifts the key at once when it is pulled out of the row", () => {
    watch(300, 600);
    pointer("pointerdown", 200, 20);
    pointer("pointermove", 203, 2);
    expect(lifted).toEqual(["Tab"]);
    expect(row.scrollLeft).toBe(0);
  });

  it("lifts the key at once with any drag where the row has nothing to scroll", () => {
    watch(300, 300);
    pointer("pointerdown", 200, 20);
    pointer("pointermove", 170, 21);
    expect(lifted).toEqual(["Tab"]);
  });

  it("leaves a press that never moved a click", () => {
    watch(300, 600);
    pointer("pointerdown", 200, 20);
    pointer("pointerup", 200, 20);
    key.click();
    expect(clicks).toBe(1);
    expect(lifted).toEqual([]);
  });
});
