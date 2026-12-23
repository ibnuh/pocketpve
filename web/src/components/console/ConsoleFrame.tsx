import { ChevronLeft, LoaderCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { cx } from "../../lib/cx.ts";
import { setConsoleBarHeight } from "./bar-inset.ts";
import { StatusDot } from "../ui/index.ts";
import { useVisualViewport } from "./useVisualViewport.ts";
import type { VisibleArea } from "./useVisualViewport.ts";

export type ConnState = "connecting" | "connected" | "closed";

const STATE_WORD: Record<ConnState, string> = { connecting: "connecting…", connected: "connected", closed: "disconnected" };

export interface ConsoleFrameProps {
  title: ReactNode;
  /** "CT 9000", "VM 106 · serial", "node shell". */
  detail?: ReactNode;
  state: ConnState;
  /** Where Back goes when there is no history (deep link). */
  backTo: string;
  /** Right side of the header. */
  actions?: ReactNode;
  /** Pinned to the bottom of the visible area, i.e. directly above the keyboard. */
  bar?: ((area: VisibleArea) => ReactNode) | undefined;
  children: (area: VisibleArea) => ReactNode;
}

/** Full-screen console scaffold. It is sized to the VISUAL viewport, so the header stays
 *  on screen, the content shrinks and `bar` sits right on top of the on-screen keyboard.
 *  The page behind cannot scroll or rubber-band while it is mounted. */
export function ConsoleFrame({ title, detail, state, backTo, actions, bar, children }: ConsoleFrameProps) {
  const area = useVisualViewport();
  const navigate = useNavigate();
  const barRef = useRef<HTMLDivElement>(null);
  const hasBar = bar !== undefined;

  // Tell the dock how tall the bar is, so its toasts float above the keys instead of
  // over them. A ResizeObserver: the height changes with the compact layout and when the
  // keyboard replaces the safe-area padding. Back to 0 when the bar or the console goes away.
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const report = () => setConsoleBarHeight(el.getBoundingClientRect().height);
    const ro = new ResizeObserver(report);
    ro.observe(el);
    report();
    return () => {
      ro.disconnect();
      setConsoleBarHeight(0);
    };
  }, [hasBar]);

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prev = { ho: html.style.overflow, bo: body.style.overflow, hb: html.style.overscrollBehavior, sg: html.style.scrollbarGutter };
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    html.style.overscrollBehavior = "none";
    // Nothing scrolls here, and the reserved scrollbar strip would cover the right edge.
    html.style.scrollbarGutter = "auto";
    return () => {
      html.style.overflow = prev.ho;
      body.style.overflow = prev.bo;
      html.style.overscrollBehavior = prev.hb;
      html.style.scrollbarGutter = prev.sg;
    };
  }, []);

  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) void navigate(-1);
    else void navigate(backTo, { replace: true });
  };

  return (
    <div
      className="fixed z-20 flex flex-col overflow-hidden bg-bg"
      style={{ top: area.top, left: area.left, width: area.width, height: area.height }}
      data-keyboard={area.keyboardOpen ? "open" : "closed"}
      data-testid="console-frame"
    >
      <header className="flex h-11 shrink-0 items-center border-b border-line bg-bg pl-[var(--sal)] pr-[var(--sar)] pt-sat [box-sizing:content-box]">
        <button
          type="button"
          aria-label="Back"
          onClick={goBack}
          className="flex size-11 shrink-0 items-center justify-center rounded-control text-fg-2 active:bg-surface-2"
        >
          <ChevronLeft size={24} aria-hidden />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-15 font-semibold leading-tight">{title}</h1>
          <div className="flex items-center gap-1.5 truncate text-xs leading-tight text-fg-2" role="status">
            {state === "connecting" ? (
              <LoaderCircle size={11} className="shrink-0 animate-spin text-accent" aria-hidden />
            ) : (
              <StatusDot tone={state === "connected" ? "ok" : "off"} size={9} status={state} />
            )}
            <span className={cx("num truncate", state === "closed" && "text-fg-2")}>
              {detail ? <>{detail} · </> : null}
              {STATE_WORD[state]}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center">{actions}</div>
      </header>
      <div className="relative min-h-0 flex-1">{children(area)}</div>
      {bar && (
        <div ref={barRef} className="shrink-0">
          {bar(area)}
        </div>
      )}
    </div>
  );
}

/** Message over the console when it is not connected (the last screen stays visible behind). */
export function ConsoleOverlay({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-10 flex items-end justify-center bg-scrim p-3 sm:items-center" data-testid="console-overlay">
      <div className="w-full max-w-sm animate-pop-in rounded-card border border-line-strong bg-surface p-4 shadow-pop">{children}</div>
    </div>
  );
}
