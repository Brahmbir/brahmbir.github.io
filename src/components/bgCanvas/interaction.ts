import type BoidSimulation from "./BoidSimulation";

/**
 * Pointer interaction for the predator.
 *
 *  - mouse: hold the left button and drag — the predator spawns at the pointer,
 *    chases it while held, and disappears on release
 *  - touch / pen: tap — a predator spawns at the tap and dives at the nearest
 *    bird for 2.4 s, then vanishes (a scroll or drag is not a tap)
 *
 * Listeners are on `window` by default because the page content sits above the
 * canvas. Returns a function that removes everything.
 */

export interface InteractionOptions {
  /** where to listen (default: window) */
  target?: Window | HTMLElement;
  /** return true to ignore a pointerdown (default: links, buttons, form fields) */
  ignore?: (e: PointerEvent) => boolean;
  /** hold + drag with the mouse chases the pointer (default true) */
  mouseChase?: boolean;
  /** tap with touch/pen sends a dive (default true) */
  touchDive?: boolean;
}

const INTERACTIVE =
  "a, button, input, textarea, select, summary, label, [role='button'], [contenteditable='true']";
const TAP_MAX_MOVE = 12; // css px
const TAP_MAX_MS = 500;

export function attachFalconInteraction(
  sim: BoidSimulation,
  opts: InteractionOptions = {}
): () => void {
  const target: EventTarget = opts.target ?? window;
  const mouseChase = opts.mouseChase ?? true;
  const touchDive = opts.touchDive ?? true;
  const ignore =
    opts.ignore ??
    ((e: PointerEvent) => e.target instanceof Element && e.target.closest(INTERACTIVE) !== null);

  let chasingId = -1;
  const tap = { id: -1, x: 0, y: 0, t: 0 };

  const endChase = () => {
    if (chasingId === -1) return;
    chasingId = -1;
    sim.releaseFalcon();
  };

  const onDown = (e: PointerEvent) => {
    if (ignore(e)) return;
    if (e.pointerType === "mouse") {
      if (!mouseChase || e.button !== 0) return;
      chasingId = e.pointerId;
      const p = sim.toCanvasCoords(e.clientX, e.clientY);
      sim.chaseFalcon(p.x, p.y);
    } else if (touchDive) {
      tap.id = e.pointerId;
      tap.x = e.clientX;
      tap.y = e.clientY;
      tap.t = e.timeStamp;
    }
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerId !== chasingId) return;
    if (e.buttons === 0) return endChase(); // button released outside the page
    const p = sim.toCanvasCoords(e.clientX, e.clientY);
    sim.chaseFalcon(p.x, p.y);
  };

  const onUp = (e: PointerEvent) => {
    if (e.pointerId === chasingId) return endChase();
    if (e.pointerId === tap.id) {
      const isTap =
        Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= TAP_MAX_MOVE &&
        e.timeStamp - tap.t <= TAP_MAX_MS;
      tap.id = -1;
      if (isTap) {
        const p = sim.toCanvasCoords(e.clientX, e.clientY);
        sim.triggerFalcon(p.x, p.y);
      }
    }
  };

  const onCancel = (e: PointerEvent) => {
    if (e.pointerId === chasingId) endChase();
    if (e.pointerId === tap.id) tap.id = -1; // the browser took it for a scroll
  };

  // dragging over text would otherwise select it
  const onSelectStart = (e: Event) => {
    if (chasingId !== -1) e.preventDefault();
  };

  target.addEventListener("pointerdown", onDown as EventListener);
  target.addEventListener("pointermove", onMove as EventListener, { passive: true });
  target.addEventListener("pointerup", onUp as EventListener);
  target.addEventListener("pointercancel", onCancel as EventListener);
  target.addEventListener("selectstart", onSelectStart);
  window.addEventListener("blur", endChase);

  return () => {
    endChase();
    target.removeEventListener("pointerdown", onDown as EventListener);
    target.removeEventListener("pointermove", onMove as EventListener);
    target.removeEventListener("pointerup", onUp as EventListener);
    target.removeEventListener("pointercancel", onCancel as EventListener);
    target.removeEventListener("selectstart", onSelectStart);
    window.removeEventListener("blur", endChase);
  };
}
