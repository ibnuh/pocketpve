import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { dismissToast, holdToast, releaseToast, useToasts } from "../../lib/toast.ts";
import type { ToastItem, ToastTone } from "../../lib/toast.ts";

const ICON: Record<ToastTone, ReactNode> = {
  info: <Info size={18} className="text-accent" aria-hidden />,
  ok: <CircleCheck size={18} className="text-ok" aria-hidden />,
  error: <CircleAlert size={18} className="text-err" aria-hidden />,
};

const SWIPE_DISMISS_PX = 64;

function ToastCard({ item }: { item: ToastItem }) {
  const drag = useRef<{ x: number; y: number; locked: boolean; dx: number } | undefined>(undefined);
  const [dragX, setDragX] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const [swipeExit, setSwipeExit] = useState<-1 | 0 | 1>(0);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" || item.closing) return;
    if ((e.target as HTMLElement).closest("button,a")) return;
    drag.current = { x: e.clientX, y: e.clientY, locked: false, dx: 0 };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        drag.current = undefined;
        return;
      }
      if (Math.abs(dx) <= 8 || Math.abs(dx) <= Math.abs(dy)) return;
      d.locked = true;
      setSwiping(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    d.dx = dx;
    setDragX(dx);
  };

  const onPointerEnd = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    setSwiping(false);
    if (d.locked && Math.abs(d.dx) > SWIPE_DISMISS_PX) {
      setSwipeExit(d.dx > 0 ? 1 : -1);
      dismissToast(item.id);
    } else {
      setDragX(0);
    }
  };

  const exitingBySwipe = item.closing && swipeExit !== 0;
  const exitingNormally = item.closing && swipeExit === 0;

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      // Read or reached for: it does not leave from under the pointer or the focus.
      onPointerEnter={() => holdToast(item.id)}
      onPointerLeave={(e) => !e.currentTarget.contains(document.activeElement) && releaseToast(item.id)}
      onFocus={() => holdToast(item.id)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && !e.currentTarget.matches(":hover") && releaseToast(item.id)}
      className={cx(
        "flex w-full max-w-[420px] touch-pan-y items-start gap-2.5 rounded-card border bg-surface-2 py-2.5 pl-3 pr-1 shadow-pop",
        item.closing ? "pointer-events-none" : "pointer-events-auto",
        item.tone === "error" ? "border-err/40" : "border-line-strong",
        exitingNormally && "animate-toast-out",
        exitingBySwipe && "transition-[transform,opacity] duration-200 ease-out",
        !item.closing && !swiping && "animate-pop-in transition-[transform,opacity] duration-150 ease-out",
      )}
      style={
        exitingBySwipe
          ? { transform: `translateX(${swipeExit * 120}%)`, opacity: 0 }
          : swiping
            ? { transform: `translateX(${dragX}px)`, opacity: Math.max(0.25, 1 - Math.abs(dragX) / 180) }
            : undefined
      }
    >
      <span className="mt-0.5 shrink-0">{ICON[item.tone]}</span>
      <div className="min-w-0 flex-1 py-px">
        <div className="text-sm font-medium leading-snug">{item.title}</div>
        {item.detail && (
          <div tabIndex={-1} className="mt-0.5 line-clamp-3 select-text text-13 leading-snug text-fg-2">
            {item.detail}
          </div>
        )}
      </div>
      {item.action && (
        <button
          type="button"
          onClick={() => {
            item.action?.onClick();
            dismissToast(item.id);
          }}
          className="-my-2.5 flex min-h-touch shrink-0 items-center rounded-control px-2.5 text-13 font-semibold text-accent transition-colors hover:bg-surface-3/60 active:bg-surface-3"
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissToast(item.id)}
        className="-my-2.5 flex size-touch shrink-0 items-center justify-center rounded-control text-fg-3 transition-colors hover:text-fg-2 active:bg-surface-3"
      >
        <X size={16} />
      </button>
    </div>
  );
}

/** Renders the toasts raised with `toast()` from lib/toast.ts. Mounted once by the app
 *  shell inside the dock above the bottom nav; screens never render it themselves. */
export function Toaster() {
  const toasts = useToasts();
  return (
    <div role="status" aria-live="polite" className="flex w-full flex-col items-center gap-2">
      {toasts.map((t) => (
        <ToastCard key={t.id} item={t} />
      ))}
    </div>
  );
}
