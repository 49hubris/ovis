/*
 * Where a key carried over the key bar would land, and the bar's keys stepping aside to show it.
 * The keys are moved with transforms only: nothing in the document changes place until the drop,
 * so the touch that carries a bar key keeps its target (lib/keyBarDrag.ts).
 */
import { dropSlot } from "./keyBarEdit.ts";
import { edgeScrollStep } from "./touchReorder.ts";

/** how far above or below the bar a key may be let go and still land on it */
const BAR_REACH_PX = 24;

export interface CarriedKey {
  /** the carried key's own button in the bar, when the bar has it */
  source: HTMLElement | null;
  /** the room the key takes in the row: its width and the gap beside it */
  room: number;
  slot: number | null;
  /** where each bar key sat in the row's scrolled content at the lift: a key mid-transition reads elsewhere */
  rest: Map<HTMLElement, { left: number; width: number }>;
  shifts: Map<HTMLElement, number>;
}

const originOf = (row: HTMLElement): number => row.getBoundingClientRect().left - row.scrollLeft;

export function carryKey(row: HTMLElement, keys: readonly HTMLElement[], source: HTMLElement | null, lifted: HTMLElement): CarriedKey {
  const origin = originOf(row);
  const rest = new Map(keys.map((key) => {
    const box = key.getBoundingClientRect();
    return [key, { left: box.left - origin, width: box.width }];
  }));
  const gap = Number.parseFloat(window.getComputedStyle(row).columnGap) || 0;
  source?.classList.add("is-lifted");
  return { source, room: (source ?? lifted).getBoundingClientRect().width + gap, slot: null, rest, shifts: new Map() };
}

/**
 * The slot the carried key would take if let go at (x, y), or null off the bar. Scrolls the row
 * under a pointer held at its end and moves the bar's keys to open that slot.
 */
export function trackCarriedKey(carried: CarriedKey, bar: Element, row: HTMLElement, keys: readonly HTMLElement[], x: number, y: number): number | null {
  const box = bar.getBoundingClientRect();
  const over = x >= box.left && x <= box.right && y >= box.top - BAR_REACH_PX && y <= box.bottom + BAR_REACH_PX;
  if (over) {
    const rowBox = row.getBoundingClientRect();
    row.scrollLeft += edgeScrollStep(x, rowBox.left, rowBox.right);
  }
  const { source, room, rest, shifts } = carried;
  const sourceAt = source === null ? -1 : keys.indexOf(source);
  // the keys after the carried one close the place it left
  const closing = (key: HTMLElement): number => sourceAt >= 0 && keys.indexOf(key) > sourceAt ? -room : 0;
  const others = keys.filter((key) => key !== source && rest.has(key));
  const origin = originOf(row);
  const slot = !over ? null : dropSlot(x, others.map((key) => {
    const at = rest.get(key)!;
    const left = origin + at.left + closing(key);
    return { left, right: left + at.width };
  }));
  others.forEach((key, place) => {
    const shift = closing(key) + (slot !== null && place >= slot ? room : 0);
    if (shift === (shifts.get(key) ?? 0)) return;
    shifts.set(key, shift);
    key.style.transform = shift === 0 ? "" : `translateX(${shift}px)`;
  });
  carried.slot = slot;
  return slot;
}

export function putCarriedKeyDown(carried: CarriedKey): void {
  for (const key of carried.shifts.keys()) key.style.transform = "";
  carried.source?.classList.remove("is-lifted");
}
