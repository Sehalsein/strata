import { useRef, type ReactNode } from "react";
import { X } from "lucide-react";

/** The strong ease-out the rest of the site uses (`--ease-out`), for the WAAPI moves below. */
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/** Past this share of its width, or this fast (px/ms), a leftward drag closes the panel. */
const DISMISS_SHARE = 0.4;
const DISMISS_VELOCITY = 0.11;
/** Movement before we decide whether the finger is swiping the panel or scrolling it. */
const SLOP = 10;

/** Resistance past the open position: the further you pull, the less it follows. */
function rubberband(overshoot: number, dimension: number, constant = 0.55) {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The docs' navigation on small screens: a glass panel that slides in from the left
 * edge and leaves the same way, by the close button, a tap on the scrim, picking a
 * page, or a swipe to the left. While the finger is down the panel follows it 1:1 and
 * the scrim fades with it; on release a flick is enough, it doesn't have to be dragged
 * far. Vertical drags still scroll the list.
 */
export function MobileNav({ onClose, children }: { onClose: () => void; children: (close: () => void) => ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; x: number; y: number; axis: "x" | "y" | null; dx: number; last: { x: number; t: number }; prev: { x: number; t: number } } | null>(null);
  const closing = useRef(false);

  /** Animate from wherever the panel is now (mid-drag included) to `toX` px, scrim with it. */
  const settle = (toX: number | "out", fromX: number) => {
    const p = panel.current;
    const s = scrim.current;
    if (!p || !s) return Promise.resolve(false);
    const width = p.offsetWidth + p.offsetLeft;
    const target = toX === "out" ? -width : toX;
    const opacity = (x: number) => String(Math.max(0, Math.min(1, 1 + x / width)));
    const duration = reducedMotion() ? 150 : 220;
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

  const close = () => {
    if (closing.current) return;
    closing.current = true;
    const dx = gesture.current?.dx ?? 0;
    gesture.current = null;
    void settle("out", dx).then(() => onClose());
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (closing.current || gesture.current || !e.isPrimary) return; // one finger at a time
    const now = { x: e.clientX, t: e.timeStamp };
    gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null, dx: 0, last: now, prev: now };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    const p = panel.current;
    if (!g || e.pointerId !== g.id || !p) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.axis) {
      if (Math.hypot(dx, dy) < SLOP) return;
      g.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (g.axis === "x") {
        p.setPointerCapture(e.pointerId); // keep tracking off the panel's edge; the release won't click a link
        p.getAnimations().forEach((a) => a.cancel()); // grab it mid-flight
        scrim.current?.getAnimations().forEach((a) => a.cancel());
      }
    }
    if (g.axis !== "x") return;
    const width = p.offsetWidth + p.offsetLeft;
    g.dx = dx < 0 ? dx : rubberband(dx, width);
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
    const elapsed = Math.max(1, g.last.t - g.prev.t);
    const velocity = (g.last.x - g.prev.x) / elapsed; // px/ms, negative = leftward
    if (g.dx < -width * DISMISS_SHARE || velocity < -DISMISS_VELOCITY) return close();
    const from = g.dx;
    gesture.current = null;
    void settle(0, from).then((done) => done && p.getAnimations().forEach((a) => a.cancel()));
  };

  return (
    <div className="fixed inset-0 z-[55] lg:hidden">
      <div ref={scrim} className="animate-in fade-in absolute inset-0 bg-black/60 backdrop-blur-sm duration-300 ease-out" onClick={close} />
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
        onPointerCancel={onPointerUp}
      >
        <button type="button" onClick={close} aria-label="Close" className="absolute top-4 right-4 text-white/50 hover:text-white">
          <X className="size-4" />
        </button>
        {children(close)}
      </div>
    </div>
  );
}
