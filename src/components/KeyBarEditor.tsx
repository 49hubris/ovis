import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ChevronLeft, ChevronRight, Mic, RotateCcw, Trash2, Undo2, type LucideIcon } from "lucide-react";

import "./KeyBarEditor.css";
import "./VoiceInput.css";

import { KEY_BAR_ITEMS_MAX, keyBarItemId, keyBarItemLabel, keyBarLayoutOf, type KeyBarItem } from "../lib/keyBar.ts";
import { watchKeyDrag } from "../lib/keyBarDrag.ts";
import { carryKey, putCarriedKeyDown, trackCarriedKey, type CarriedKey } from "../lib/keyBarDrop.ts";
import { editKeyBar, KEY_PALETTE_BASIC, KEY_PALETTE_FUNCTION, ownKeys, pushUndo, type KeyBarEdit, type KeyBarEditState } from "../lib/keyBarEdit.ts";
import { NO_STICKY_MODIFIERS } from "../lib/keys.ts";
import { useSettings } from "../lib/settings.ts";
import { useT } from "../lib/i18n.ts";
import { KeyBar } from "./KeyBar.tsx";
import { KeyBarPalette, keyBarKeyName } from "./KeyBarPalette.tsx";

/** what the bar draws in its row beside the keys: the Input line switch, Paste and Attach */
const FIXED_KEYS = new Set(["direct", "paste", "attach"]);

const nothing = (): void => {};
const noAttach = (): null => null;

/**
 * The key bar editor: the palette of keys over a phone's lower end that draws the real bar, where
 * keys are dropped, moved and taken off. `children` follow the palette's groups in its scroll.
 */
export function KeyBarEditor({ children }: { children?: ReactNode }) {
  const t = useT();
  const { settings, own, update } = useSettings();
  const items = settings.keyBarItems;
  const onBar = new Set(items.map(keyBarItemId));
  const layout = keyBarLayoutOf(items);
  const direct = settings.terminalInputMode !== "line";
  const full = items.length >= KEY_BAR_ITEMS_MAX;

  const [undo, setUndo] = useState<KeyBarEditState[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; onBar: boolean; off: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const phoneRef = useRef<HTMLDivElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<string | null>(null);
  const showNext = useRef<string | null>(null);
  const hintId = useId();

  const apply = (edit: KeyBarEdit): boolean => {
    const { keyBarItems, keyBarCustomItems, keyBarOwnKeys } = own();
    const before: KeyBarEditState = { keyBarItems, keyBarCustomItems, keyBarOwnKeys };
    const after = editKeyBar(before, edit);
    setNote(null);
    if (after === before) return false;
    setUndo((stack) => pushUndo(stack, before));
    update(after);
    return true;
  };
  const place = (item: KeyBarItem, slot: number): boolean => {
    const placed = apply({ type: "place", item, slot });
    if (placed) showNext.current = keyBarItemId(item);
    else if (!onBar.has(keyBarItemId(item)) && full) setNote(t("The key bar is full."));
    return placed;
  };
  const undoLast = (): void => {
    const last = undo.at(-1);
    if (last === undefined) return;
    setUndo(undo.slice(0, -1));
    setNote(null);
    update(last);
  };

  const barKeys = (): HTMLElement[] => {
    const row = phoneRef.current?.querySelector(".key-bar-row");
    return row ? Array.from(row.querySelectorAll<HTMLElement>(":scope > .key")).filter((key) => !FIXED_KEYS.has(key.dataset["key"] ?? "")) : [];
  };

  const pickedIndex = picked === null ? -1 : items.findIndex((item) => keyBarItemId(item) === picked);
  const pickedItem = pickedIndex < 0 ? null : items[pickedIndex]!;

  // The bar's keys are tab stops of the real bar's own making: here one of them is the stop, the
  // arrow keys walk the rest, and the picked one is marked. Its buttons are KeyBar's, so both are
  // set on them after each render.
  useLayoutEffect(() => {
    const keys = barKeys();
    const stop = Math.max(0, pickedIndex);
    keys.forEach((key, index) => {
      key.tabIndex = index === stop ? 0 : -1;
      key.classList.toggle("is-picked", index === pickedIndex);
    });
    for (const fixed of phoneRef.current?.querySelectorAll<HTMLElement>(".key-bar button") ?? []) if (!keys.includes(fixed)) fixed.tabIndex = -1;
    const at = (id: string | null): HTMLElement | undefined => id === null ? undefined : keys[items.findIndex((item) => keyBarItemId(item) === id)];
    at(showNext.current)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    showNext.current = null;
    if (focusNext.current !== null) (at(focusNext.current) ?? undoRef.current)?.focus();
    focusNext.current = null;
  });

  const notes = { pinned: t("The mic and the keyboard key stay at the right end."), fixed: t("This button keeps its own place on the bar.") };
  const live = useRef({ items, apply, place, notes });
  live.current = { items, apply, place, notes };

  useEffect(() => {
    const root = rootRef.current;
    const phone = phoneRef.current;
    if (!root || !phone) return;
    const itemOf = (id: string): KeyBarItem | undefined => {
      const state = own();
      return [...state.keyBarItems, ...ownKeys(state), ...KEY_PALETTE_BASIC, ...KEY_PALETTE_FUNCTION].find((item) => keyBarItemId(item) === id);
    };
    const barItemAt = (target: Element): { key: HTMLElement; index: number; item: KeyBarItem } | null => {
      const key = target.closest<HTMLElement>(".key-bar-row > .key");
      const index = key === null ? -1 : barKeys().indexOf(key);
      const item = live.current.items[index];
      return key === null || item === undefined ? null : { key, index, item };
    };
    let carried: CarriedKey | null = null;
    const track = (x: number, y: number): number | null => {
      const row = phone.querySelector<HTMLElement>(".key-bar-row");
      const bar = phone.querySelector(".key-bar");
      if (carried === null || row === null || bar === null) return null;
      const wasOff = carried.slot === null;
      const slot = trackCarriedKey(carried, bar, row, barKeys(), x, y);
      if ((slot === null) !== wasOff) setDrag((current) => current === null ? current : { ...current, off: slot === null });
      return slot;
    };
    const settle = (): void => {
      if (carried === null) return;
      delete root.dataset["dragging"];
      putCarriedKeyDown(carried);
      carried = null;
      setDrag(null);
    };

    const stopDrag = watchKeyDrag(root, {
      keyAt: (target) => {
        const chip = target.closest<HTMLElement>("[data-palette-key]");
        if (chip !== null) return chip.getAttribute("aria-disabled") === "true" ? null : { id: chip.dataset["paletteKey"]!, element: chip };
        const barItem = phone.contains(target) ? barItemAt(target) : null;
        return barItem === null ? null : { id: keyBarItemId(barItem.item), element: barItem.key };
      },
      onLift: ({ id, element }) => {
        const row = phone.querySelector<HTMLElement>(".key-bar-row");
        if (row === null) return;
        const keys = barKeys();
        const source = keys[live.current.items.findIndex((item) => keyBarItemId(item) === id)] ?? null;
        carried = carryKey(row, keys, source, element);
        root.dataset["dragging"] = "";
        setPicked(null);
        setNote(null);
        setDrag({ id, onBar: source !== null, off: true });
      },
      onMove: (_key, x, y) => { track(x, y); },
      onDrop: ({ id }, x, y) => {
        const slot = track(x, y);
        const wasOnBar = carried?.source != null;
        settle();
        const item = itemOf(id);
        if (item === undefined) return;
        if (slot !== null) live.current.place(item, slot);
        else if (wasOnBar) live.current.apply({ type: "remove", id });
      },
      onCancel: settle,
    });

    // The bar is the real one, and its keys would type, latch and open panels: in the editor a
    // press only picks a key or says why a fixed one stays, so its own handlers never hear it.
    const silence = (event: Event): void => event.stopPropagation();
    const silenced = ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture", "mousedown", "contextmenu"];
    for (const type of silenced) phone.addEventListener(type, silence, true);
    const onClick = (event: MouseEvent): void => {
      event.stopPropagation();
      const target = event.target as Element;
      const barItem = barItemAt(target);
      if (barItem !== null) {
        setPicked(keyBarItemId(barItem.item));
        setNote(null);
      } else if (target.closest(".key-bar-pinned") !== null) setNote(live.current.notes.pinned);
      else if (target.closest(".key-bar-row > .key") !== null) setNote(live.current.notes.fixed);
    };
    const onFocus = (event: FocusEvent): void => {
      // a long press focuses the key it lifts: that key is being carried, not picked
      if (carried !== null) return;
      const barItem = barItemAt(event.target as Element);
      if (barItem !== null) setPicked(keyBarItemId(barItem.item));
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const barItem = barItemAt(event.target as Element);
      if (barItem === null || event.altKey || event.ctrlKey || event.metaKey) return;
      const id = keyBarItemId(barItem.item);
      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (step !== 0 && event.shiftKey) {
        focusNext.current = id;
        live.current.apply({ type: "shift", id, by: step });
      } else if (step !== 0) barKeys()[barItem.index + step]?.focus();
      else if (event.key === "Delete" || event.key === "Backspace") {
        const neighbour = live.current.items[barItem.index + 1] ?? live.current.items[barItem.index - 1];
        // with no key left, the focus goes to Undo
        focusNext.current = neighbour === undefined ? "" : keyBarItemId(neighbour);
        live.current.apply({ type: "remove", id });
      } else return;
      event.preventDefault();
    };
    phone.addEventListener("click", onClick, true);
    phone.addEventListener("focusin", onFocus);
    phone.addEventListener("keydown", onKeyDown);
    return () => {
      stopDrag();
      settle();
      for (const type of silenced) phone.removeEventListener(type, silence, true);
      phone.removeEventListener("click", onClick, true);
      phone.removeEventListener("focusin", onFocus);
      phone.removeEventListener("keydown", onKeyDown);
    };
  }, [own]);

  const pickedName = pickedItem === null ? "" : keyBarKeyName(pickedItem, t);
  const pickedCap = pickedItem === null ? "" : pickedItem.type === "panel" ? pickedName : keyBarItemLabel(pickedItem);
  const status = note ?? (pickedItem === null ? t("Drag a key onto the bar, or tap it.") : `${pickedCap} · ${pickedIndex + 1}/${items.length}`);
  // an end's tool stays a live button that does nothing: a disabled one would drop the keyboard's focus to the page
  const tool = (label: string, Icon: LucideIcon, off: boolean, onPress: () => void, ref?: Ref<HTMLButtonElement>) => (
    <button type="button" ref={ref} className="icon-button" aria-label={label} title={label} aria-disabled={off || undefined} onClick={() => { if (!off) onPress(); }}><Icon aria-hidden="true" /></button>
  );

  return (
    <div className="key-bar-settings key-bar-editor" ref={rootRef}>
      <KeyBarPalette onBar={onBar} mine={ownKeys(settings)} full={full} carried={drag?.id ?? null}
        onToggle={(item) => { if (onBar.has(keyBarItemId(item))) apply({ type: "remove", id: keyBarItemId(item) }); else place(item, items.length); }}
        onForget={(id) => { apply({ type: "forget", id }); }} onCreate={(item) => place(item, items.length)}>
        {children}
      </KeyBarPalette>
      <div className="key-bar-editor-dock">
        <div className="key-bar-editor-tools">
          <p className="key-bar-editor-status" role="status">{status}</p>
          {pickedItem !== null && <>
            {tool(t("Move {name} left", { name: pickedName }), ChevronLeft, pickedIndex === 0, () => apply({ type: "shift", id: picked!, by: -1 }))}
            {tool(t("Move {name} right", { name: pickedName }), ChevronRight, pickedIndex === items.length - 1, () => apply({ type: "shift", id: picked!, by: 1 }))}
            {tool(t("Remove {name}", { name: pickedName }), Trash2, false, () => apply({ type: "remove", id: picked! }))}
          </>}
          <span className="key-bar-editor-tools-rule" aria-hidden="true" />
          {tool(t("Undo"), Undo2, undo.length === 0, undoLast, undoRef)}
          {tool(t("Restore defaults"), RotateCcw, layout === "full", () => apply({ type: "reset" }))}
        </div>
        <div className="key-bar-editor-phone" ref={phoneRef} role="group" aria-label={t("Key bar preview")} aria-describedby={hintId}>
          <div className="key-bar-editor-screen" aria-hidden="true">
            <span className="key-bar-editor-prompt">~ $</span>
            {drag?.onBar && <span className="key-bar-editor-drop" data-active={drag.off || undefined}><Trash2 aria-hidden="true" />{t("Drop here to take it off the bar")}</span>}
          </div>
          <KeyBar items={items} modifiers={NO_STICKY_MODIFIERS} onKey={nothing} onToggleModifier={nothing}
            directTyping={direct} onToggleDirect={nothing} onPaste={nothing} onToggleKeyboard={nothing}
            {...(direct && settings.terminalAttachButton ? { onAttach: noAttach } : {})}
            floating={layout === "lean"} lineSwitch={layout === "custom"}
            mic={direct ? <span className="key-bar-mic"><span className="voice-mic-wrap"><button type="button" className="voice-mic" aria-label={t("Microphone")}><Mic aria-hidden="true" /></button></span></span> : undefined} />
          <p id={hintId} hidden>{t("Arrow keys choose a key, Shift with an arrow moves it, and Delete takes it off the bar.")}</p>
        </div>
      </div>
    </div>
  );
}
