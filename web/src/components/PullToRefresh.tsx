import { useQueryClient } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cx } from "../lib/cx.ts";
import { IDLE, PULL_THRESHOLD, atLeast, justArmed, step, type PullEvent, type PullState } from "../lib/pull-refresh.ts";

/** Pill size and where it rests (below the header) while refreshing. */
const PILL = 40;
const REST = 16;
const HIDDEN = -PILL - 8;
const SPRING_MS = 200;

type Phase = "idle" | "pulling" | "armed" | "refreshing";

/** Can a touch that starts on `target` begin a pull? Checked once, at touchstart. */
function eligible(target: EventTarget | null): boolean {
  if (window.scrollY > 0 || (document.scrollingElement?.scrollTop ?? 0) > 0) return false;
  const root = document.documentElement;
  // A BottomSheet / ConfirmSheet is open, or the app lock covers the screen.
  if ("sheetOpen" in root.dataset || "ppCover" in root.dataset) return false;
  // Full-height pages (console, VNC): vertical drags belong to the terminal.
  if (document.querySelector("[data-page-fill]") || !document.querySelector("[data-page-header]")) return false;
  for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
    if (el.matches("input, textarea, select, [contenteditable=''], [contenteditable='true'], [data-no-pull]")) return false;
    // An inner scroller that is not at its top scrolls up first.
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return false;
  }
  return true;
}

/** Pull down at the top of a screen to refetch its active queries (no page reload).
 *  Mounted once by the app shell; the browser's own pull-to-refresh is off
 *  (`overscroll-behavior-y: none`, and installed PWAs never had it). Touch only. */
export function PullToRefresh() {
  const qc = useQueryClient();
  const wrap = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const spin = useRef<HTMLSpanElement>(null);
  const [phase, setPhase] = useState<Phase>("idle");

  useEffect(() => {
    let state: PullState = IDLE;
    let reduced = false;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;

    const place = (y: number, distance: number, animate: boolean) => {
      const p = pill.current;
      const s = spin.current;
      if (!p || !s) return;
      p.style.transition = animate ? `transform ${SPRING_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity ${SPRING_MS}ms` : "none";
      if (reduced) {
        // No rubber band: the indicator appears in place and fills in.
        p.style.transform = `translate(-50%, ${y <= HIDDEN ? HIDDEN : REST}px)`;
        p.style.opacity = String(Math.min(1, distance / PULL_THRESHOLD));
        s.style.transform = "";
      } else {
        p.style.transform = `translate(-50%, ${y}px)`;
        p.style.opacity = String(Math.min(1, distance / (PULL_THRESHOLD * 0.6)));
        s.style.transform = `rotate(${Math.round(distance * 4)}deg)`;
      }
    };

    const show = (top: number) => {
      clearTimeout(hideTimer);
      if (wrap.current) {
        wrap.current.style.top = `${top}px`;
        wrap.current.hidden = false;
      }
    };

    const hide = () => {
      place(HIDDEN, 0, true);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (wrap.current && state.phase === "idle") wrap.current.hidden = true;
      }, SPRING_MS);
    };

    const apply = (ev: PullEvent, e?: TouchEvent): void => {
      const prev = state;
      const next = step(prev, ev);
      // Still deciding: hold on to a move that heads down. At the top the browser has
      // nothing to scroll that way, and one unclaimed move would let it take the whole
      // gesture (every later touchmove turns uncancelable). Sideways and upward moves pass.
      if (e && next.phase === "tracking" && ev.type === "move") {
        const dy = ev.y - next.y;
        if (dy > 0 && dy >= Math.abs(ev.x - next.x) && e.cancelable) e.preventDefault();
      }
      if (next.phase === "pulling") {
        // Only a claimed pull blocks the browser; if it already owns the gesture, let go.
        if (e && !e.cancelable) return apply({ type: "cancel" });
        e?.preventDefault();
        if (justArmed(prev, next)) navigator.vibrate?.(10);
      }
      state = next;
      if (next.phase === "pulling") {
        place(next.distance + HIDDEN, next.distance, false);
        setPhase(next.armed ? "armed" : "pulling");
      } else if ((next.phase === "idle" || next.phase === "ignored") && prev.phase !== next.phase) {
        // Released early, cancelled or a sideways swipe: spring back.
        hide();
        setPhase("idle");
      }
      if (next.phase !== "tracking" && next.phase !== "pulling") detach();
      if (next.phase === "refreshing" && prev.phase !== "refreshing") void refresh();
    };

    const refresh = async () => {
      setPhase("refreshing");
      place(REST, PULL_THRESHOLD, true);
      await atLeast(qc.refetchQueries({ type: "active" }));
      if (!alive) return;
      state = step(state, { type: "settled" });
      hide();
      setPhase("idle");
    };

    const onStart = (e: TouchEvent) => {
      if (state.phase !== "idle" || e.touches.length !== 1 || !eligible(e.target)) return;
      const t = e.touches[0]!;
      reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      show(document.querySelector("[data-page-header]")?.getBoundingClientRect().bottom ?? 0);
      state = step(state, { type: "start", x: t.clientX, y: t.clientY });
      // Non-passive only for the length of this gesture, so ordinary scrolling never waits.
      window.addEventListener("touchmove", onMove, { passive: false });
      window.addEventListener("touchend", onEnd, { passive: true });
      window.addEventListener("touchcancel", onCancel, { passive: true });
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (e.touches.length !== 1 || !t) return apply({ type: "cancel" });
      apply({ type: "move", x: t.clientX, y: t.clientY }, e);
    };
    const onEnd = () => apply({ type: "end" });
    const onCancel = () => apply({ type: "cancel" });
    function detach() {
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onCancel);
      // The gesture ended without a pull: back to idle for the next touch.
      if (state.phase === "ignored") state = IDLE;
    }

    window.addEventListener("touchstart", onStart, { passive: true });
    return () => {
      alive = false;
      clearTimeout(hideTimer);
      window.removeEventListener("touchstart", onStart);
      detach();
    };
  }, [qc]);

  return (
    <div
      ref={wrap}
      hidden
      aria-hidden={phase !== "refreshing"}
      className="pointer-events-none fixed inset-x-0 z-[25] h-32 overflow-hidden wide:left-[calc(var(--rail)+var(--sal))]"
    >
      <div
        ref={pill}
        data-pull-state={phase}
        className={cx(
          "absolute left-1/2 top-0 flex items-center justify-center rounded-full border border-line bg-surface shadow-pop",
          phase === "idle" || phase === "pulling" ? "text-fg-2" : "text-accent",
        )}
        style={{ width: PILL, height: PILL, transform: `translate(-50%, ${HIDDEN}px)` }}
      >
        <span ref={spin} className="flex">
          <RotateCw size={20} strokeWidth={2.25} className={cx(phase === "refreshing" && "animate-spin")} aria-hidden />
        </span>
        <span role="status" className="sr-only">
          {phase === "refreshing" ? "Refreshing" : ""}
        </span>
      </div>
    </div>
  );
}
