/** Firewall log of a guest or the node: parsed lines (newest first) with filters, a live
 *  tail, and a detail sheet that can block the source address on a guest. */
import { ArrowUpToLine, Ban, Pause, Play, RotateCw, ScrollText } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/cx.ts";
import { formatDateTime } from "../../lib/format.ts";
import { blockableSource, DEFAULT_FILTER, describePacket, holdNewer, matchesFilter } from "../../lib/firewall-log.ts";
import type { FwLogFilter, FwLogLine } from "../../lib/firewall-log.ts";
import { useFirewallLog } from "../../lib/firewall-log-queries.ts";
import { useTrackedTasks } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, Chip, EmptyState, ErrorState, Freshness, Gap, KeyValue, ListRow, SearchInput, SheetAction, SkeletonRows } from "../ui/index.ts";
import { ActionBadge } from "./parts.tsx";
import { Notice } from "../guest/shared.tsx";

const SHOW_STEP = 200;
/** The newest rows render in fixed slots (keyed by position): a burst at the top changes
 *  their text instead of inserting rows above them, so nothing on screen is pushed down.
 *  More than a phone screenful; the rows past it are keyed by line and move off screen. */
const HEAD_SLOTS = 40;
/** Enough placeholder rows to reach past the bottom of a tall screen, so that the line count
 *  and whatever follows the log do not stand on screen and then get pushed out of it. */
const LOADING_ROWS = 16;
/** The list counts as "at the top" until its top edge is this far above the viewport. */
const TOP_SLOP = 64;

const pad = (n: number) => String(n).padStart(2, "0");
/** "10:01:30" today, "19 Nov 10:01" before. */
/** `today` is `new Date().toDateString()`: rows only need the day, so they re-render on a new day, not on every poll. */
function shortTime(ms: number | undefined, today: string): string {
  if (ms === undefined) return "–";
  const d = new Date(ms);
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (d.toDateString() === today) return hms;
  return `${d.getDate()} ${d.toLocaleString(undefined, { month: "short" })} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const dirLabel = (d: FwLogLine["direction"]) => (d === "in" ? "IN" : d === "out" ? "OUT" : d === "forward" ? "FWD" : "");

// Memoised: a live log keeps up to a few hundred rows and the poll adds lines every few seconds.
const LogRow = memo(function LogRow({ l, today, onOpen, showGuest }: { l: FwLogLine; today: string; onOpen: (l: FwLogLine) => void; showGuest: boolean }) {
  if (!l.action) {
    return (
      <ListRow
        className="row-own"
        onClick={() => onOpen(l)}
        leading={<span className="num w-16 shrink-0 font-mono text-2xs text-fg-3">{shortTime(l.time, today)}</span>}
        title={<span className="text-14 text-fg-2">{l.message ?? l.raw}</span>}
      />
    );
  }
  const port = describePacket(l);
  return (
    <ListRow
      className="row-own"
      onClick={() => onOpen(l)}
      align="start"
      leading={
        <span className="mt-0.5 w-16 shrink-0 font-mono text-2xs leading-5 text-fg-3">
          <span className="num block">{shortTime(l.time, today)}</span>
          <span className="text-fg-2">{dirLabel(l.direction)}</span>
        </span>
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          <ActionBadge action={l.action} />
          <span className="truncate font-mono text-14">{port}</span>
          {l.policy && <span className="shrink-0 text-13 text-fg-3">policy</span>}
        </span>
      }
      subtitle={
        <span className="block truncate font-mono text-13">
          {l.src ?? "?"} → {l.dst ?? "?"}
          {showGuest && l.vmid ? <span className="text-fg-3"><Gap />{l.vmid}</span> : null}
        </span>
      }
      chevron
    />
  );
});

export interface LogBlockOption {
  /** "Block on web-01 (CT 9000)" */
  label: string;
  /** Why it cannot be done (protected guest, read-only), shown instead. */
  blocked?: string | undefined;
}

export function FirewallLog({
  path,
  blockFor,
  onBlock,
  emptyHint,
  showGuest = true,
}: {
  /** PVE path of the log. */
  path: string;
  /** Whether a line's source can be blocked, and on which guest. */
  blockFor?: (l: FwLogLine) => LogBlockOption | undefined;
  onBlock?: (l: FwLogLine, ip: string) => void;
  emptyHint?: string;
  /** Show the guest id on each line (the node log mixes guests). */
  showGuest?: boolean;
}) {
  const [follow, setFollow] = useState(true);
  const log = useFirewallLog(path, follow);
  const [f, setF] = useState<FwLogFilter>(DEFAULT_FILTER);
  const [show, setShow] = useState(SHOW_STEP);
  const [picked, setPicked] = useState<FwLogLine | undefined>();
  const last = useRef<FwLogLine | undefined>(undefined);
  if (picked) last.current = picked;
  const sheetLine = picked ?? last.current;
  const today = new Date().toDateString();

  const filtered = useMemo(() => log.lines.filter((l) => matchesFilter(l, f)).reverse(), [log.lines, f]);
  const packets = useMemo(() => log.lines.filter((l) => l.action).length, [log.lines]);
  const set = <K extends keyof FwLogFilter>(k: K, v: FwLogFilter[K]) => {
    setF((p) => ({ ...p, [k]: v }));
    setShow(SHOW_STEP);
  };

  // Live tail. At the top the newest lines take over the head slots. Scrolled down into older
  // lines, newer ones are held back (nothing is inserted above the reader, so there is no
  // scroll position to correct, which iOS momentum scrolling would fight) and a pill counts
  // them; back at the top they show.
  const listRef = useRef<HTMLDivElement>(null);
  const [heldAt, setHeldAt] = useState<number | undefined>();
  const newest = log.lines[log.lines.length - 1]?.n;
  const newestRef = useRef(newest);
  useEffect(() => {
    newestRef.current = newest;
    // The file was rotated and numbering restarted: hold at the new end.
    if (heldAt !== undefined && newest !== undefined && newest < heldAt) setHeldAt(newest);
  }, [newest, heldAt]);
  useEffect(() => {
    let away = false;
    const onScroll = () => {
      const el = listRef.current;
      const next = !!el && el.getBoundingClientRect().top < -TOP_SLOP;
      if (next === away) return;
      away = next;
      setHeldAt(next ? newestRef.current : undefined);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const { lines: visible, pending } = useMemo(() => holdNewer(filtered, heldAt), [filtered, heldAt]);
  const pills = Math.min(3, useTrackedTasks().length);

  const blockOpt = sheetLine && blockableSource(sheetLine) ? blockFor?.(sheetLine) : undefined;
  const src = sheetLine ? blockableSource(sheetLine) : undefined;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <SearchInput className="min-w-0 flex-1" value={f.q} onChange={(v) => set("q", v)} placeholder="IP, port, protocol" label="Filter log" />
        <Button
          size="md"
          variant={follow ? "secondary" : "ghost"}
          icon={follow ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
          onClick={() => setFollow((x) => !x)}
          aria-pressed={follow}
        >
          {follow ? "Live" : "Paused"}
        </Button>
      </div>
      <div className="-mx-gutter -mt-1 flex gap-2 overflow-x-auto px-gutter py-1">
        <Chip selected={f.action === "all"} onClick={() => set("action", "all")}>
          All
        </Chip>
        <Chip selected={f.action === "blocked"} onClick={() => set("action", "blocked")}>
          Dropped
        </Chip>
        <Chip selected={f.action === "ACCEPT"} onClick={() => set("action", "ACCEPT")}>
          Accepted
        </Chip>
        <span className="w-px shrink-0 bg-line" aria-hidden />
        <Chip selected={f.direction === "in"} onClick={() => set("direction", f.direction === "in" ? "all" : "in")}>
          In
        </Chip>
        <Chip selected={f.direction === "out"} onClick={() => set("direction", f.direction === "out" ? "all" : "out")}>
          Out
        </Chip>
        <Chip selected={!f.packetsOnly} onClick={() => set("packetsOnly", !f.packetsOnly)}>
          Logger lines
        </Chip>
      </div>

      {log.status === "error" ? (
        <ErrorState error={log.error} onRetry={log.reload} retrying={log.busy} />
      ) : log.status === "loading" ? (
        <Card pad="none">
          <SkeletonRows count={LOADING_ROWS} />
        </Card>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<ScrollText size={22} aria-hidden />}
          title={log.lines.length === 0 ? "Log is empty" : packets === 0 ? "No packets logged" : "No line matches"}
          description={
            log.lines.length === 0 || packets === 0
              ? (emptyHint ?? "Packets are logged only for rules with a log level, or for the policy when its log level is set in the firewall options.")
              : "Change the filters to see more."
          }
        />
      ) : (
        <>
          <div ref={listRef}>
            <Card pad="none">
              {visible.slice(0, show).map((l, i) => (
                <LogRow key={i < HEAD_SLOTS ? `slot-${i}` : l.n} l={l} today={today} onOpen={setPicked} showGuest={showGuest} />
              ))}
            </Card>
          </div>
          {visible.length > show && (
            <Button full variant="ghost" onClick={() => setShow((s) => s + SHOW_STEP)}>
              Show older lines
            </Button>
          )}
        </>
      )}
      {pending > 0 && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--spacing-nav-outer)+var(--sab)+12px)] z-20 flex justify-center px-gutter wide:bottom-6"
          style={pills ? { marginBottom: pills * 64 } : undefined}
        >
          <button
            type="button"
            onClick={() => window.scrollTo({ top: 0 })}
            className="pointer-events-auto relative inline-flex h-9 animate-fade-in items-center gap-1.5 rounded-full bg-accent px-3 text-13 font-medium text-accent-fg shadow-pop before:absolute before:-inset-y-1 before:inset-x-0"
          >
            <ArrowUpToLine size={15} aria-hidden />
            <span className="num">
              {pending} new {pending === 1 ? "line" : "lines"}
            </span>
          </button>
        </div>
      )}
      <div className="flex items-center justify-between gap-3 text-13 text-fg-3">
        <span className="num">
          {log.status === "ready" ? `${filtered.length} of ${log.lines.length} lines${log.truncated ? " (older lines skipped)" : ""}` : ""}
        </span>
        <span className="flex items-center gap-2">
          {log.updatedAt > 0 && <Freshness className="text-xs" updatedAt={log.updatedAt} />}
          <button type="button" aria-label="Reload log" onClick={log.reload} className="pressable -m-2 rounded-chip p-2 text-fg-2">
            <RotateCw size={16} className={cx(log.busy && "animate-spin")} aria-hidden />
          </button>
        </span>
      </div>

      <BottomSheet pad="none" open={!!picked} onClose={() => setPicked(undefined)} title={sheetLine?.action ? "Logged packet" : "Log line"} subtitle={sheetLine?.time ? formatDateTime(sheetLine.time / 1000) : undefined}>
        {sheetLine && (
          <>
            {sheetLine.action && (
              <div className="flex flex-wrap items-center gap-2 px-gutter pb-3">
                <ActionBadge action={sheetLine.action} />
                {sheetLine.policy && <span className="text-13 text-fg-2">by the chain policy</span>}
              </div>
            )}
            <KeyValue
              className="border-y border-line"
              items={[
                !!sheetLine.action && { label: "Direction", value: sheetLine.direction === "in" ? "Incoming" : sheetLine.direction === "out" ? "Outgoing" : (sheetLine.direction ?? "–") },
                !!sheetLine.action && { label: "Packet", value: describePacket(sheetLine), mono: true },
                !!sheetLine.src && { label: "Source", value: `${sheetLine.src}${sheetLine.spt !== undefined ? ` port ${sheetLine.spt}` : ""}`, mono: true, wrap: true },
                !!sheetLine.dst && { label: "Destination", value: `${sheetLine.dst}${sheetLine.dpt !== undefined ? ` port ${sheetLine.dpt}` : ""}`, mono: true, wrap: true },
                !!sheetLine.chain && { label: "Chain", value: sheetLine.chain, mono: true },
                sheetLine.vmid !== undefined && { label: "Guest", value: sheetLine.vmid === 0 ? "host" : String(sheetLine.vmid), mono: true },
                { label: "Line", value: sheetLine.raw, mono: true, wrap: true },
              ]}
            />
            {src && blockOpt && (
              <div className="pt-1">
                {blockOpt.blocked && (
                  <Notice tone="blocked" className="mx-gutter mt-2 mb-1">
                    {blockOpt.blocked}
                  </Notice>
                )}
                <SheetAction
                  icon={<Ban size={18} aria-hidden />}
                  label={`Block ${src}`}
                  description={blockOpt.label}
                  tone="danger"
                  disabled={!!blockOpt.blocked || !onBlock}
                  onClick={() => {
                    const l = sheetLine;
                    setPicked(undefined);
                    onBlock?.(l, src);
                  }}
                />
              </div>
            )}
          </>
        )}
      </BottomSheet>
    </div>
  );
}
