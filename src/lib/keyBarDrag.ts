/*
 * Picking a key up in the key bar editor. A mouse or pen lifts it once the pointer has moved a few
 * pixels with the button down; a finger lifts it by holding still (HOLD_MS), so a swipe still scrolls
 * the palette and the bar's row. A finger is followed through touch events, as lib/touchReorder.ts
 * does: once a key is up its moves are cancelled so nothing scrolls under it, which a pointer event
 * cannot do after the touch began.
 *
 * The lifted key is drawn as a copy that follows the pointer; the key itself stays in the document
 * the whole time, because a touch whose target leaves the document stops reaching the page.
 */
import { HOLD_MS, heldStill } from "./touchReorder.ts";

export interface LiftableKey {
  id: string;
  element: HTMLElement;
}

export interface KeyDragHandlers {
  keyAt: (target: Element) => LiftableKey | null;
  onLift: (key: LiftableKey) => void;
  /** every frame while a key is up, so the bar can scroll under a pointer held at its edge */
  onMove: (key: LiftableKey, x: number, y: number) => void;
  onDrop: (key: LiftableKey, x: number, y: number) => void;
  onCancel: () => void;
}

const MOUSE_SLOP_PX = 4;
const LIFT_HAPTIC_MS = 8;

export function watchKeyDrag(root: HTMLElement, handlers: KeyDragHandlers): () => void {
  let press: { key: LiftableKey; x: number; y: number; pointer: number | null; timer: number } | null = null;
  let lift: { key: LiftableKey; ghost: HTMLElement; x: number; y: number; grabX: number; grabY: number; frame: number } | null = null;
  let swallowClick = false;

  const clearPress = (): void => {
    if (press !== null) window.clearTimeout(press.timer);
    press = null;
  };

  const frame = (): void => {
    if (lift === null) return;
    // `translate`, not `transform`: the copy's CSS `scale` would scale a transform's offset with it
    lift.ghost.style.translate = `${lift.x - lift.grabX}px ${lift.y - lift.grabY}px`;
    handlers.onMove(lift.key, lift.x, lift.y);
    lift.frame = window.requestAnimationFrame(frame);
  };

  const pickUp = (): void => {
    if (press === null) return;
    const { key, x, y } = press;
    clearPress();
    if (!key.element.isConnected) return;
    const box = key.element.getBoundingClientRect();
    const drawn = window.getComputedStyle(key.element);
    const ghost = key.element.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("id");
    ghost.className = `key key-bar-editor-ghost`;
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${box.width}px`;
    ghost.style.height = `${box.height}px`;
    ghost.style.borderRadius = drawn.borderRadius;
    document.body.appendChild(ghost);
    document.getSelection?.()?.removeAllRanges();
    lift = { key, ghost, x, y, grabX: x - box.left, grabY: y - box.top, frame: 0 };
    handlers.onLift(key);
    frame();
  };

  const putDown = (): LiftableKey | null => {
    if (lift === null) return null;
    window.cancelAnimationFrame(lift.frame);
    lift.ghost.remove();
    const { key } = lift;
    lift = null;
    return key;
  };

  const drop = (x: number, y: number): void => {
    const key = putDown();
    if (key !== null) handlers.onDrop(key, x, y);
  };

  const cancel = (): void => {
    clearPress();
    if (putDown() !== null) handlers.onCancel();
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0 || lift !== null) return;
    const key = event.target instanceof Element ? handlers.keyAt(event.target) : null;
    clearPress();
    if (key !== null) press = { key, x: event.clientX, y: event.clientY, pointer: event.pointerId, timer: 0 };
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === "touch") return;
    if (press !== null && press.pointer === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOUSE_SLOP_PX) pickUp();
    if (lift === null) return;
    event.preventDefault();
    lift.x = event.clientX;
    lift.y = event.clientY;
  };
  const onPointerUp = (event: PointerEvent): void => {
    if (event.pointerType === "touch") return;
    clearPress();
    if (lift === null) return;
    // the click this release makes on whatever is under it is not a tap
    swallowClick = true;
    window.setTimeout(() => { swallowClick = false; }, 0);
    drop(event.clientX, event.clientY);
  };
  const onPointerCancel = (event: PointerEvent): void => {
    if (event.pointerType !== "touch") cancel();
  };

  const onTouchStart = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (lift !== null || event.touches.length !== 1 || !touch) {
      cancel();
      return;
    }
    clearPress();
    const key = event.target instanceof Element ? handlers.keyAt(event.target) : null;
    if (key === null) return;
    press = { key, x: touch.clientX, y: touch.clientY, pointer: null, timer: window.setTimeout(() => {
      if (press === null) return;
      navigator.vibrate?.(LIFT_HAPTIC_MS);
      pickUp();
    }, HOLD_MS) };
  };
  const onTouchMove = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (!touch) return;
    if (press !== null && press.pointer === null) {
      if (!heldStill(touch.clientX - press.x, touch.clientY - press.y)) clearPress();
      return;
    }
    if (lift === null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    lift.x = touch.clientX;
    lift.y = touch.clientY;
  };
  const onTouchEnd = (event: TouchEvent): void => {
    if (press?.pointer === null) clearPress();
    if (lift === null) return;
    // the click a lifted finger would make is not a tap on the key under it
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
    drop(lift.x, lift.y);
  };

  const onClick = (event: MouseEvent): void => {
    if (!swallowClick) return;
    swallowClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  // a long press opens no menu while it lifts a key
  const onContextMenu = (event: Event): void => {
    if (press !== null || lift !== null) event.preventDefault();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (lift === null || event.key !== "Escape" || event.isComposing) return;
    // this Escape puts the key back: it does not also close the editor
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  };

  root.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointermove", onPointerMove, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerCancel, true);
  root.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
  window.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
  window.addEventListener("touchcancel", cancel, { capture: true, passive: true });
  window.addEventListener("click", onClick, true);
  root.addEventListener("contextmenu", onContextMenu, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", cancel);
  return () => {
    cancel();
    root.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
    root.removeEventListener("touchstart", onTouchStart, { capture: true });
    window.removeEventListener("touchmove", onTouchMove, { capture: true });
    window.removeEventListener("touchend", onTouchEnd, { capture: true });
    window.removeEventListener("touchcancel", cancel, { capture: true });
    window.removeEventListener("click", onClick, true);
    root.removeEventListener("contextmenu", onContextMenu, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", cancel);
  };
}
