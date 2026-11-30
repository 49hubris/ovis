import { describe, expect, it } from "bun:test";

import { DEFAULT_KEY_BAR_ITEMS, KEY_BAR_ITEMS_MAX, KEY_BAR_LEAN_ITEMS, keyBarItemId, sanitizeKeyBarItems, type KeyBarItem } from "./keyBar.ts";
import { dropSlot, editKeyBar, isOwnKey, KEY_BAR_UNDO_MAX, KEY_PALETTE_BASIC, KEY_PALETTE_FUNCTION, ownKeys, pushUndo, type KeyBarEditState } from "./keyBarEdit.ts";

const ESC: KeyBarItem = { type: "key", key: "Escape" };
const TAB: KeyBarItem = { type: "key", key: "Tab" };
const CTRL: KeyBarItem = { type: "modifier", modifier: "ctrl" };
const F5: KeyBarItem = { type: "key", key: "F5" };
const STATUS: KeyBarItem = { type: "text", text: "git status", enter: true };
const PREFIX: KeyBarItem = { type: "steps", steps: [{ key: "b", modifiers: { ctrl: true, alt: false, shift: false } }, { key: "t", modifiers: { ctrl: false, alt: false, shift: false } }] };

const bar = (keyBarItems: KeyBarItem[], keyBarOwnKeys: KeyBarItem[] = [], keyBarCustomItems: KeyBarItem[] | null = null): KeyBarEditState => ({ keyBarItems, keyBarCustomItems, keyBarOwnKeys });
const id = keyBarItemId;

describe("the key bar editor's palette", () => {
  it("offers only keys the stored bar keeps, each once", () => {
    const offered = [...KEY_PALETTE_BASIC, ...KEY_PALETTE_FUNCTION];
    expect(sanitizeKeyBarItems(offered, [])).toEqual(offered);
  });

  it("tells a key of the person's own from a key every bar can take", () => {
    expect([ESC, CTRL, F5, { type: "panel", panel: "history" } as KeyBarItem].map(isOwnKey)).toEqual([false, false, false, false]);
    expect([STATUS, PREFIX, { type: "key", key: "k", modifiers: { ctrl: true, alt: false, shift: false } } as KeyBarItem, { type: "key", key: "-" } as KeyBarItem].map(isOwnKey)).toEqual([true, true, true, true]);
  });

  it("lists My keys in the order they were made, then the ones only the bar holds", () => {
    expect(ownKeys(bar([ESC, PREFIX, STATUS], [STATUS]))).toEqual([STATUS, PREFIX]);
    expect(ownKeys(bar([ESC, TAB]))).toEqual([]);
  });
});

describe("dropping a key on the bar", () => {
  it("adds a key at the spot it is dropped on", () => {
    expect(editKeyBar(bar([ESC, TAB, CTRL]), { type: "place", item: F5, slot: 1 }).keyBarItems).toEqual([ESC, F5, TAB, CTRL]);
    expect(editKeyBar(bar([ESC, TAB]), { type: "place", item: F5, slot: 99 }).keyBarItems).toEqual([ESC, TAB, F5]);
  });

  it("moves a key the bar already has instead of adding it twice", () => {
    expect(editKeyBar(bar([ESC, TAB, CTRL]), { type: "place", item: ESC, slot: 2 }).keyBarItems).toEqual([TAB, CTRL, ESC]);
    expect(editKeyBar(bar([ESC, TAB, CTRL]), { type: "place", item: CTRL, slot: 0 }).keyBarItems).toEqual([CTRL, ESC, TAB]);
  });

  it("adds nothing to a full bar, and still moves a key it has", () => {
    const full: KeyBarItem[] = Array.from({ length: KEY_BAR_ITEMS_MAX }, (_, index) => ({ type: "text", text: `line ${index}`, enter: false }));
    const state = bar(full);
    expect(editKeyBar(state, { type: "place", item: F5, slot: 0 })).toBe(state);
    expect(editKeyBar(state, { type: "place", item: full[3]!, slot: 0 }).keyBarItems.map(id).slice(0, 2)).toEqual([id(full[3]!), id(full[0]!)]);
  });

  it("keeps a new key of the person's own in My keys", () => {
    expect(editKeyBar(bar([ESC]), { type: "place", item: STATUS, slot: 1 }).keyBarOwnKeys).toEqual([STATUS]);
    expect(editKeyBar(bar([ESC]), { type: "place", item: F5, slot: 1 }).keyBarOwnKeys).toEqual([]);
  });

  it("finds the slot from where the pointer is among the keys", () => {
    const boxes = [{ left: 0, right: 40 }, { left: 44, right: 84 }, { left: 88, right: 168 }];
    expect([-5, 19, 21, 64, 65, 127, 129, 500].map((x) => dropSlot(x, boxes))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(dropSlot(10, [])).toBe(0);
  });
});

describe("moving and removing a key", () => {
  it("steps a key one place left or right, and stops at the ends", () => {
    const state = bar([ESC, TAB, CTRL]);
    expect(editKeyBar(state, { type: "shift", id: id(TAB), by: -1 }).keyBarItems).toEqual([TAB, ESC, CTRL]);
    expect(editKeyBar(state, { type: "shift", id: id(TAB), by: 1 }).keyBarItems).toEqual([ESC, CTRL, TAB]);
    expect(editKeyBar(state, { type: "shift", id: id(ESC), by: -1 })).toBe(state);
    expect(editKeyBar(state, { type: "shift", id: id(CTRL), by: 1 })).toBe(state);
  });

  it("takes a key off the bar, keeping one of the person's own in My keys", () => {
    const off = editKeyBar(bar([ESC, STATUS, TAB]), { type: "remove", id: id(STATUS) });
    expect(off.keyBarItems).toEqual([ESC, TAB]);
    expect(off.keyBarOwnKeys).toEqual([STATUS]);
    expect(editKeyBar(bar([ESC, TAB]), { type: "remove", id: id(ESC) })).toEqual(bar([TAB]));
  });

  it("forgets a key of the person's own everywhere", () => {
    expect(editKeyBar(bar([ESC, STATUS], [STATUS, PREFIX]), { type: "forget", id: id(STATUS) })).toEqual(bar([ESC], [PREFIX]));
  });

  it("hands back the same state when an edit changes nothing, so no undo step is made of it", () => {
    const state = bar([ESC, TAB, CTRL], [STATUS]);
    expect(editKeyBar(state, { type: "place", item: TAB, slot: 1 })).toBe(state);
    expect(editKeyBar(state, { type: "remove", id: id(F5) })).toBe(state);
    expect(editKeyBar(state, { type: "forget", id: id(PREFIX) })).toBe(state);
    expect(editKeyBar(bar([...DEFAULT_KEY_BAR_ITEMS]), { type: "reset" }).keyBarItems).toEqual(DEFAULT_KEY_BAR_ITEMS);
  });
});

describe("back to the default bar", () => {
  it("sets the bar aside as the custom one and loses none of the person's own keys", () => {
    const edited = [ESC, STATUS, F5];
    const reset = editKeyBar(bar(edited, [PREFIX]), { type: "reset" });
    expect(reset.keyBarItems).toEqual(DEFAULT_KEY_BAR_ITEMS);
    expect(reset.keyBarCustomItems).toEqual(edited);
    expect(reset.keyBarOwnKeys).toEqual([PREFIX, STATUS]);
  });

  it("keeps the custom bar set aside earlier when the bar was a fixed layout", () => {
    expect(editKeyBar(bar([...KEY_BAR_LEAN_ITEMS], [], [ESC, F5]), { type: "reset" }).keyBarCustomItems).toEqual([ESC, F5]);
  });
});

describe("undo", () => {
  it("keeps the newest steps and drops the oldest past its limit", () => {
    let stack: KeyBarEditState[] = [];
    for (let index = 0; index < KEY_BAR_UNDO_MAX + 3; index++) stack = pushUndo(stack, bar([{ type: "text", text: `step ${index}`, enter: false }]));
    expect(stack).toHaveLength(KEY_BAR_UNDO_MAX);
    expect(stack.at(-1)!.keyBarItems).toEqual([{ type: "text", text: `step ${KEY_BAR_UNDO_MAX + 2}`, enter: false }]);
    expect(stack[0]!.keyBarItems).toEqual([{ type: "text", text: "step 3", enter: false }]);
  });
});
