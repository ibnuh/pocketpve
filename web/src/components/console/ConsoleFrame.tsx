import { Check, ChevronDown, ChevronLeft, LoaderCircle, SquareTerminal, Star } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { cx } from "../../lib/cx.ts";
import { isFavourite, useFavourites } from "../../lib/favourites.ts";
import { GUEST_KIND, guestName, isRunning } from "../../lib/guests.ts";
import { useCurrentHostId } from "../../lib/overview.ts";
import { useGuests, useNodeName } from "../../lib/queries.ts";
import { setBarInset } from "./bar-inset.ts";
import { BottomSheet, Gap, ListRow, StatusDot } from "../ui/index.ts";
import { useVisualViewport } from "./useVisualViewport.ts";
import type { VisibleArea } from "./useVisualViewport.ts";

export type ConnState = "connecting" | "connected" | "closed";

const STATE_WORD: Record<ConnState, string> = { connecting: "connecting…", connected: "connected", closed: "disconnected" };

interface ConsoleSwitchContextValue {
  allowSwitch: boolean;
  currentKey?: string | undefined;
}

const ConsoleSwitchContext = createContext<ConsoleSwitchContextValue>({ allowSwitch: false });

/** Supplies in-console switcher configuration to any nested ConsoleFrame (terminal or VNC). */
export function ConsoleSwitchProvider({
  allowSwitch,
  currentKey,
  children,
}: {
  allowSwitch: boolean;
  currentKey?: string | undefined;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ allowSwitch, currentKey }), [allowSwitch, currentKey]);
  return <ConsoleSwitchContext.Provider value={value}>{children}</ConsoleSwitchContext.Provider>;
}

export interface ConsoleFrameProps {
  title: ReactNode;
  /** "CT 9000", "VM 106 · serial", "node shell". */
  detail?: ReactNode;
  state: ConnState;
  /** Where Back goes when there is no history (deep link). */
  backTo: string;
  /** Enable the quick console switcher in the header (disabled for one-shot tasks like upgrade). */
  allowSwitch?: boolean | undefined;
  /** Identifier of the active console ("node", "lxc/104", "qemu/106") for the switcher checkmark. */
  currentKey?: string | undefined;
  /** Right side of the header. */
  actions?: ReactNode;
  /** Pinned to the bottom of the visible area, i.e. directly above the keyboard. */
  bar?: ((area: VisibleArea) => ReactNode) | undefined;
  children: (area: VisibleArea) => ReactNode;
}

function ConsoleSwitcherList({
  currentKey,
  onPick,
}: {
  currentKey?: string | undefined;
  onPick: (to: string, key: string) => void;
}) {
  const node = useNodeName();
  const { data: guests } = useGuests();
  const favourites = useFavourites();
  const hostId = useCurrentHostId();

  const running = useMemo(() => {
    const list = (guests ?? []).filter((g) => isRunning(g) && !g.template);
    const favSet = new Set<string>();
    if (hostId) {
      for (const g of list) {
        if (isFavourite(favourites, { host: hostId, type: g.type, vmid: g.vmid })) {
          favSet.add(`${g.type}/${g.vmid}`);
        }
      }
    }
    return list
      .map((g) => ({ guest: g, key: `${g.type}/${g.vmid}`, fav: favSet.has(`${g.type}/${g.vmid}`) }))
      .sort((a, b) => {
        if (a.fav !== b.fav) return a.fav ? -1 : 1;
        return guestName(a.guest).localeCompare(guestName(b.guest), undefined, { numeric: true, sensitivity: "base" });
      });
  }, [guests, favourites, hostId]);

  const isNodeCurrent = currentKey === "node";

  return (
    <div className="divide-y divide-line">
      <ListRow
        leading={
          <span className="flex size-8 items-center justify-center rounded-control bg-surface-2 text-fg">
            <SquareTerminal size={16} aria-hidden />
          </span>
        }
        title={node ?? "Node"}
        subtitle="Node shell"
        trailing={isNodeCurrent ? <Check size={18} className="text-accent" aria-label="Current console" /> : undefined}
        onClick={() => onPick("/console/node", "node")}
        pressProps={isNodeCurrent ? { "aria-current": "page" } : undefined}
      />
      {running.map(({ guest: g, key, fav }) => {
        const active = currentKey === key;
        const to = g.type === "lxc" ? `/console/lxc/${g.vmid}` : `/console/qemu/${g.vmid}?mode=vnc`;
        return (
          <ListRow
            key={key}
            leading={<StatusDot status={g.status} size={11} />}
            title={
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span className="truncate">{guestName(g)}</span>
                {fav && <Star size={12} className="shrink-0 fill-current text-accent" aria-label="Favourite" />}
              </span>
            }
            subtitle={
              <span className="num">
                {GUEST_KIND[g.type].short} {g.vmid}
              </span>
            }
            trailing={active ? <Check size={18} className="text-accent" aria-label="Current console" /> : undefined}
            onClick={() => onPick(to, key)}
            pressProps={active ? { "aria-current": "page" } : undefined}
          />
        );
      })}
      {running.length === 0 && (
        <p className="px-gutter py-4 text-center text-13 text-fg-3">No other running containers or VMs.</p>
      )}
    </div>
  );
}

/** Full-screen console scaffold. It is sized to the VISUAL viewport, so the header stays
 *  on screen, the content shrinks and `bar` sits right on top of the on-screen keyboard.
 *  The page behind cannot scroll or rubber-band while it is mounted. */
export function ConsoleFrame({ title, detail, state, backTo, allowSwitch, currentKey, actions, bar, children }: ConsoleFrameProps) {
  const area = useVisualViewport();
  const navigate = useNavigate();
  const barRef = useRef<HTMLDivElement>(null);
  const hasBar = bar !== undefined;
  const ctx = useContext(ConsoleSwitchContext);
  const canSwitch = allowSwitch ?? ctx.allowSwitch;
  const activeKey = currentKey ?? ctx.currentKey;
  const [switcherOpen, setSwitcherOpen] = useState(false);

  // Tell the dock how tall the bar is, so its toasts float above the keys instead of
  // over them. A ResizeObserver: the height changes with the compact layout and when the
  // keyboard replaces the safe-area padding. Back to 0 when the bar or the console goes away.
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const report = () => setBarInset(el.getBoundingClientRect().height);
    const ro = new ResizeObserver(report);
    ro.observe(el);
    report();
    return () => {
      ro.disconnect();
      setBarInset(0);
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

  const handleSwitch = (to: string, key: string) => {
    setSwitcherOpen(false);
    if (key === activeKey) return;
    void navigate(to, { replace: true });
  };

  const statusLine = (
    <div className="flex items-center gap-1.5 truncate text-xs leading-tight text-fg-2" role="status">
      {state === "connecting" ? (
        <LoaderCircle size={11} className="shrink-0 animate-spin text-accent" aria-hidden />
      ) : (
        <StatusDot tone={state === "connected" ? "ok" : "off"} size={9} status={state} />
      )}
      {/* A long detail is what gets cut off on a phone, never the state. */}
      <span className="num flex min-w-0 whitespace-pre">
        {detail ? <span className="truncate">{detail}</span> : null}
        <span className="shrink-0">
          {detail ? <Gap /> : null}
          {STATE_WORD[state]}
        </span>
      </span>
    </div>
  );

  return (
    <>
      <main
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
          {canSwitch ? (
            <button
              type="button"
              aria-label="Switch console"
              aria-haspopup="dialog"
              aria-expanded={switcherOpen}
              onClick={() => setSwitcherOpen(true)}
              className="pressable flex min-h-11 min-w-0 flex-1 items-center rounded-control px-1.5 text-left"
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1">
                  <span className="truncate text-15 font-semibold leading-tight text-fg">{title}</span>
                  <ChevronDown size={15} className="shrink-0 text-fg-2" aria-hidden />
                </span>
                {statusLine}
              </span>
            </button>
          ) : (
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-15 font-semibold leading-tight">{title}</h1>
              {statusLine}
            </div>
          )}
          <div className="flex shrink-0 items-center">{actions}</div>
        </header>
        <div className="relative min-h-0 flex-1">{children(area)}</div>
        {bar && (
          <div ref={barRef} className="shrink-0">
            {bar(area)}
          </div>
        )}
      </main>
      {canSwitch && (
        <BottomSheet
          pad="none"
          open={switcherOpen}
          onClose={() => setSwitcherOpen(false)}
          title="Switch console"
          subtitle="Node shell and running guests"
        >
          {switcherOpen && <ConsoleSwitcherList currentKey={activeKey} onPick={handleSwitch} />}
        </BottomSheet>
      )}
    </>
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
