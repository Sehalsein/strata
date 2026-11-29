import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

/** The strong ease-out the rest of the site uses (`--ease-out`), for the WAAPI moves below. */
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/** Past this share of its width, or this fast (px/ms), a leftward drag closes the panel. */
const DISMISS_SHARE = 0.4;
const DISMISS_VELOCITY = 0.11;
/** A finger held still this long before lifting has stopped: no flick. */
const STILL_MS = 80;
/** Movement before we decide whether the finger is swiping the panel or scrolling it. */
const SLOP = 10;
const RUBBER = 0.55;

/** Resistance past the open position: the further you pull, the less it follows. */
function rubberband(overshoot: number, dimension: number) {
  return (overshoot * dimension * RUBBER) / (dimension + RUBBER * Math.abs(overshoot));
}

/** The pull that produced a rubber-banded offset, so a grab mid-snap-back starts from it. */
function unrubberband(offset: number, dimension: number) {
  return offset <= 0 ? offset : (offset * dimension) / (RUBBER * (dimension - Math.min(offset, dimension * 0.99)));
}

/** Where the panel is drawn right now, mid-animation included (its translateX in px). */
function renderedX(el: HTMLElement) {
  const t = getComputedStyle(el).transform;
  return t && t !== "none" ? new DOMMatrixReadOnly(t).m41 : 0;
}

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

type Gesture = { id: number; x: number; y: number; base: number; axis: "x" | "y" | null; dx: number; last: { x: number; t: number }; prev: { x: number; t: number } };

/**
 * The docs' navigation on small screens: a glass panel that slides in from the left
 * edge and leaves the same way, by the close button, a tap on the scrim, Escape,
 * picking a page, or a swipe to the left. While the finger is down the panel follows it
 * 1:1 (from wherever it was drawn, if grabbed mid-move) and the scrim fades with it; on
 * release a flick is enough, it doesn't have to be dragged far. Vertical drags still
 * scroll the list. Focus moves into the panel, stays there while it's open, and goes
 * back where it was when it closes.
 */
export function MobileNav({ onClose, children }: { onClose: () => void; children: (close: (then?: () => void) => void) => ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const closing = useRef(false);

  /** Animate from `fromX` (where it's drawn now) to `toX` px, scrim with it. */
  const settle = (toX: number | "out", fromX: number) => {
    const p = panel.current;
    const s = scrim.current;
    if (!p || !s) return Promise.resolve(false);
    const width = p.offsetWidth + p.offsetLeft;
    const target = toX === "out" ? -width : toX;
    const opacity = (x: number) => String(Math.max(0, Math.min(1, 1 + x / width)));
    const duration = reducedMotion() ? 150 : 220;
    p.getAnimations().forEach((a) => a.cancel());
    s.getAnimations().forEach((a) => a.cancel());
    const frames = reducedMotion()
      ? { panel: [{ opacity: 1 }, { opacity: toX === "out" ? 0 : 1 }], scrim: [{ opacity: opacity(fromX) }, { opacity: opacity(target) }] }
      : { panel: [{ transform: `translateX(${fromX}px)` }, { transform: `translateX(${target}px)` }], scrim: [{ opacity: opacity(fromX) }, { opacity: opacity(target) }] };
    const a = p.animate(frames.panel, { duration, easing: EASE_OUT, fill: "forwards" });
    s.animate(frames.scrim, { duration, easing: EASE_OUT, fill: "forwards" });
    p.style.transform = "";
    s.style.opacity = "";
    // Grabbing the panel mid-move cancels this animation; that's expected, not an error.
    return a.finished.then(
      () => true,
      () => false,
    );
  };

  /** Slide out from wherever the panel is drawn, then unmount (and `then`, e.g. go to a page). */
  const close = (then?: () => void) => {
    if (closing.current) return;
    closing.current = true;
    const p = panel.current;
    const from = gesture.current?.axis === "x" ? gesture.current.dx : p ? renderedX(p) : 0;
    gesture.current = null;
    void settle("out", from).then(() => {
      onClose();
      then?.();
    });
  };

  /** Back to open, from wherever it's drawn: a drag that didn't dismiss, or one the browser took over. */
  const snapBack = () => {
    const p = panel.current;
    const from = gesture.current?.dx ?? (p ? renderedX(p) : 0);
    gesture.current = null;
    void settle(0, from).then((done) => done && p?.getAnimations().forEach((a) => a.cancel()));
  };

  // Keyboard: focus into the panel, Tab kept inside it, Escape closes, focus restored after.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("button, a[href]")?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close();
      if (e.key !== "Tab" || !panel.current) return;
      const items = [...panel.current.querySelectorAll<HTMLElement>("button, a[href]")];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && (document.activeElement === first || !panel.current.contains(document.activeElement))) (e.preventDefault(), last.focus());
      else if (!e.shiftKey && (document.activeElement === last || !panel.current.contains(document.activeElement))) (e.preventDefault(), first.focus());
    };
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (closing.current || gesture.current || !e.isPrimary) return; // one finger at a time
    const now = { x: e.clientX, t: e.timeStamp };
    gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, base: 0, axis: null, dx: 0, last: now, prev: now };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    const p = panel.current;
    if (!g || e.pointerId !== g.id || !p) return;
    const width = p.offsetWidth + p.offsetLeft;
    if (!g.axis) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.hypot(dx, dy) < SLOP) return;
      g.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (g.axis === "x") {
        p.setPointerCapture(e.pointerId); // keep tracking off the panel's edge; the release won't click a link
        // Grab it mid-flight: hold it where it's drawn, and track from there.
        g.base = unrubberband(renderedX(p), width);
        g.x = e.clientX;
        p.getAnimations().forEach((a) => a.cancel());
        scrim.current?.getAnimations().forEach((a) => a.cancel());
      }
    }
    if (g.axis !== "x") return;
    const pull = g.base + (e.clientX - g.x);
    g.dx = pull < 0 ? pull : rubberband(pull, width);
    g.prev = g.last;
    g.last = { x: e.clientX, t: e.timeStamp };
    // Straight onto the element: no transition, no React render per move.
    p.style.transform = `translateX(${g.dx}px)`;
    if (scrim.current) scrim.current.style.opacity = String(Math.max(0, 1 + Math.min(0, g.dx) / width));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const g = gesture.current;
    const p = panel.current;
    if (!g || e.pointerId !== g.id || !p) return;
    if (g.axis !== "x") return void (gesture.current = null);
    const width = p.offsetWidth + p.offsetLeft;
    // The speed at release: the last two moves, unless the finger had stopped before lifting.
    const still = e.timeStamp - g.last.t > STILL_MS;
    const velocity = still ? 0 : (g.last.x - g.prev.x) / Math.max(1, g.last.t - g.prev.t); // px/ms, negative = leftward
    if (g.dx < -width * DISMISS_SHARE || velocity < -DISMISS_VELOCITY) return close();
    snapBack();
  };

  /** The browser or the system took the pointer: not a dismissal, so it goes back open. */
  const onPointerCancel = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id) return;
    if (g.axis === "x") snapBack();
    else gesture.current = null;
  };

  return (
    <div className="fixed inset-0 z-[55] lg:hidden">
      <div ref={scrim} className="animate-in fade-in absolute inset-0 bg-black/60 backdrop-blur-sm duration-300 ease-out" onClick={() => close()} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Guides"
        className="glass animate-in slide-in-from-left-[calc(100%+0.75rem)] absolute inset-y-3 left-3 w-72 touch-pan-y overflow-y-auto overscroll-contain rounded-[1.5rem] p-4 pt-5 duration-300 ease-out select-none motion-reduce:fade-in"
        style={{ backgroundColor: "rgba(18,20,26,0.92)" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        <button type="button" onClick={() => close()} aria-label="Close" className="absolute top-4 right-4 text-white/50 hover:text-white">
          <X className="size-4" />
        </button>
        {children(close)}
      </div>
    </div>
  );
}
