import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { cx } from "../../lib/cx.ts";
import { dismissToast, useToasts } from "../../lib/toast.ts";
import type { ToastTone } from "../../lib/toast.ts";

const ICON: Record<ToastTone, React.ReactNode> = {
  info: <Info size={18} className="text-accent" aria-hidden />,
  ok: <CircleCheck size={18} className="text-ok" aria-hidden />,
  error: <CircleAlert size={18} className="text-err" aria-hidden />,
};

/** Renders the toasts raised with `toast()` from lib/toast.ts. Mounted once by the app
 *  shell inside the dock above the bottom nav; screens never render it themselves. */
export function Toaster() {
  const toasts = useToasts();
  return (
    <div role="status" aria-live="polite" className="flex w-full flex-col items-center gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cx(
            "pointer-events-auto flex w-full max-w-[420px] animate-pop-in items-start gap-2.5 rounded-card border bg-surface-2 py-2.5 pl-3 pr-1 shadow-pop",
            t.tone === "error" ? "border-err/40" : "border-line-strong",
          )}
        >
          <span className="mt-0.5 shrink-0">{ICON[t.tone]}</span>
          <div className="min-w-0 flex-1 py-px">
            <div className="text-sm font-medium leading-snug">{t.title}</div>
            {t.detail && <div tabIndex={-1} className="mt-0.5 line-clamp-3 select-text text-13 leading-snug text-fg-2">{t.detail}</div>}
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => dismissToast(t.id)}
            className="-my-2.5 flex size-10 shrink-0 items-center justify-center rounded-control text-fg-3 active:bg-surface-3"
          >
            <X size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
