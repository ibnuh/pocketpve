import { ArrowDownToLine, LoaderCircle, Radio, RotateCw, SearchX, WrapText } from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { pve, pvePath } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import {
  appendLog,
  filterTerms,
  logSeverity,
  matchesTerms,
  parseLogLine,
  serviceName,
  splitJournal,
  useServices,
} from "../../lib/node-queries.ts";
import type { LogBlock, SyslogLine } from "../../lib/node-queries.ts";
import { useTrackedTasks } from "../../lib/tasks.ts";
import { EmptyState, ErrorState, Freshness, IconButton, SearchInput, Select, Skeleton } from "../ui/index.ts";
import { useDebouncedUrlParam, useUrlParam } from "./url.ts";

const TAIL = 200;
const CAP = 500;
const FOLLOW_MS = 3000;
const PAGE = 5000;
const MAX_PAGES = 8;

interface Stream {
  blocks: LogBlock[];
  nextId: number;
  status: "loading" | "ready" | "error";
  error?: unknown;
  updatedAt: number;
  busy: boolean;
  /** The service log was longer than we were willing to page through. */
  truncated: boolean;
}
const EMPTY: Stream = { blocks: [], nextId: 0, status: "loading", updatedAt: 0, busy: true, truncated: false };

/** YYYY-MM-DD of two days ago, for the syslog `since` filter. */
function sinceDate(): string {
  const d = new Date(Date.now() - 2 * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Tail of the system journal, or of one service's log, that only ever fetches what is
 *  new: the journal continues from its cursor and the service log from a line offset.
 *  Appends go through `appendLog`, so finished blocks keep their identity. */
function useLogStream(node: string, service: string, follow: boolean) {
  const [state, setState] = useState<Stream>(EMPTY);
  const pos = useRef<{ gen: number; cursor?: string; offset: number; since: string; busy: boolean }>({
    gen: 0,
    offset: 0,
    since: sinceDate(),
    busy: false,
  });

  const fetchMore = useCallback(
    async (initial: boolean) => {
      const p = pos.current;
      if (p.busy) return;
      p.busy = true;
      const gen = p.gen;
      setState((s) => ({ ...s, busy: true }));
      try {
        let add: string[] = [];
        let truncated = false;
        if (!service) {
          const params: Record<string, string | number> = !initial && p.cursor ? { startcursor: p.cursor } : { lastentries: TAIL };
          const raw = await pve.get<string[]>(pvePath("nodes", node, "journal"), params);
          if (gen !== p.gen) return;
          const { lines, cursor } = splitJournal(Array.isArray(raw) ? raw : []);
          if (cursor) p.cursor = cursor;
          add = lines;
        } else {
          // The service log is only readable from its start: page forward to the end once,
          // keep the tail, then continue from the offset.
          let pages = 0;
          for (;;) {
            const rows = await pve.get<SyslogLine[]>(pvePath("nodes", node, "syslog"), {
              service,
              since: p.since,
              start: p.offset,
              limit: PAGE,
            });
            if (gen !== p.gen) return;
            const real = (Array.isArray(rows) ? rows : []).filter((r) => typeof r.t === "string" && r.t !== "-- No entries --");
            p.offset += real.length;
            add = [...add, ...real.map((r) => r.t)].slice(-CAP);
            pages++;
            if (real.length < PAGE) break;
            if (pages >= MAX_PAGES) {
              truncated = true;
              break;
            }
          }
          if (initial) add = add.slice(-TAIL);
        }
        setState((s) => {
          const next = appendLog(initial ? [] : s.blocks, initial ? 0 : s.nextId, add, CAP);
          return { blocks: next.blocks, nextId: next.nextId, status: "ready", updatedAt: Date.now(), busy: false, truncated: truncated || (!initial && s.truncated) };
        });
      } catch (error) {
        if (gen !== p.gen) return;
        // Keep what is on screen; only a failed first load is a full error.
        setState((s) => (s.status === "ready" ? { ...s, busy: false } : { ...s, status: "error", error, busy: false }));
      } finally {
        if (gen === p.gen) p.busy = false;
      }
    },
    [node, service],
  );

  // (Re)start when the source changes.
  useEffect(() => {
    const p = pos.current;
    p.gen++;
    delete p.cursor;
    p.offset = 0;
    p.busy = false;
    setState(EMPTY);
    void fetchMore(true);
    return () => {
      p.gen++;
    };
  }, [fetchMore]);

  // Follow: poll for new lines, but only while the page is actually being looked at.
  useEffect(() => {
    if (!follow) return;
    const tick = () => {
      if (document.visibilityState === "visible") void fetchMore(false);
    };
    const id = setInterval(tick, FOLLOW_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [follow, fetchMore]);

  return { state, refresh: () => void fetchMore(state.status !== "ready") };
}

interface BlockProps {
  block: LogBlock;
  /** Date of the last line before this block, to know whether a date divider is due. */
  prevDate: string | undefined;
  terms: string[];
  wrap: boolean;
}

const sameTerms = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/** One block of up to 50 lines. Memoised on the block's identity: only the block that is
 *  still filling re-renders when lines arrive. */
const Block = memo(
  function Block({ block, prevDate, terms, wrap }: BlockProps) {
    let date = prevDate;
    return (
      <>
        {block.lines.map((l) => {
          if (!matchesTerms(l.text, terms)) return null;
          const p = parseLogLine(l.text);
          const newDay = p.date !== undefined && p.date !== date;
          if (p.date !== undefined) date = p.date;
          const sev = logSeverity(p.message);
          return (
            <div key={l.id}>
              {newDay && (
                <div className="sticky left-0 flex items-center gap-2 px-3 pt-2 pb-1 font-sans text-2xs font-medium text-fg-3">
                  <span className="h-px flex-1 bg-line" />
                  {p.date}
                  <span className="h-px flex-1 bg-line" />
                </div>
              )}
              <div className={cx("px-3 py-px", wrap ? "whitespace-pre-wrap pl-[5.25rem] -indent-[4.5rem] [overflow-wrap:anywhere]" : "whitespace-pre")}>
                {p.time && <span className="text-fg-3">{p.time} </span>}
                {p.unit && <span className="font-semibold text-fg-2">{p.unit} </span>}
                <span className={sev === "err" ? "text-err" : sev === "warn" ? "text-warn" : undefined}>{p.message}</span>
              </div>
            </div>
          );
        })}
      </>
    );
  },
  (a, b) => a.block === b.block && a.prevDate === b.prevDate && a.wrap === b.wrap && sameTerms(a.terms, b.terms),
);

const lastDate = (b: LogBlock | undefined): string | undefined => {
  for (let i = (b?.lines.length ?? 0) - 1; i >= 0; i--) {
    const d = parseLogLine((b as LogBlock).lines[i]?.text ?? "").date;
    if (d) return d;
  }
  return undefined;
};

const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 140;
const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

export function LogsTab({ node, slot }: { node: string; slot: HTMLElement | null }) {
  const [service, setService] = useUrlParam<string>("service", "");
  const [q, setQ, flushQ] = useDebouncedUrlParam("q");
  const [wrapParam, setWrapParam] = useUrlParam<string>("wrap", "");
  const [followParam, setFollowParam] = useUrlParam<string>("follow", "");
  const wrap = wrapParam === "1";
  const follow = followParam === "1";
  const dq = useDeferredValue(q);
  const terms = useMemo(() => filterTerms(dq), [dq]);
  const services = useServices(node).data;
  const { state, refresh } = useLogStream(node, service, follow);
  const pills = Math.min(3, useTrackedTasks().length);

  const options = useMemo(() => {
    const names = (services ?? [])
      .filter((s) => s["unit-state"] !== "not-found")
      .map((s) => ({ value: s.service, label: serviceName(s) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    if (service && !names.some((n) => n.value === service)) names.unshift({ value: service, label: service });
    return [{ value: "", label: "System journal (all units)" }, ...names];
  }, [services, service]);

  const total = useMemo(() => state.blocks.reduce((n, b) => n + b.lines.length, 0), [state.blocks]);
  const matching = useMemo(
    () => (terms.length === 0 ? total : state.blocks.reduce((n, b) => n + b.lines.filter((l) => matchesTerms(l.text, terms)).length, 0)),
    [state.blocks, terms, total],
  );

  // Newest is at the bottom: land there, and stay there while following unless the user
  // scrolled up to read.
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const on = () => {
      stick.current = atBottom();
      setAway(!stick.current);
    };
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useEffect(() => {
    stick.current = true;
  }, [service]);
  useLayoutEffect(() => {
    if (state.status === "ready" && stick.current) toBottom();
  }, [state.blocks, state.status, wrap, terms]);

  const controls = (
    <div className="flex items-center gap-1 px-gutter pb-2">
      <SearchInput value={q} onChange={setQ} onBlur={flushQ} placeholder="Filter lines" label="Filter log lines" className="mr-1 min-w-0 flex-1" />
      <IconButton
        label={wrap ? "Wrap lines: on" : "Wrap lines: off"}
        aria-pressed={wrap}
        icon={<WrapText size={20} />}
        className={wrap ? "bg-accent-soft text-accent" : undefined}
        onClick={() => setWrapParam(wrap ? "" : "1")}
      />
      <IconButton
        label={follow ? "Follow: on (every 3 s)" : "Follow: off"}
        aria-pressed={follow}
        icon={<Radio size={20} className={follow ? "animate-pulse" : undefined} />}
        className={follow ? "bg-accent-soft text-accent" : undefined}
        onClick={() => setFollowParam(follow ? "" : "1")}
      />
      <IconButton
        label="Load new lines"
        icon={state.busy ? <LoaderCircle size={20} className="animate-spin" /> : <RotateCw size={20} />}
        disabled={state.busy}
        onClick={refresh}
      />
    </div>
  );

  return (
    <>
      {slot && createPortal(controls, slot)}
      <Select
        label="Log source"
        compact
        value={service}
        onChange={(v) => setService(v)}
        options={options}
        className="mb-3"
      />
      {state.status === "error" ? (
        <ErrorState error={state.error} onRetry={refresh} retrying={state.busy} />
      ) : state.status === "loading" ? (
        <div className="space-y-2 rounded-card border border-line bg-surface p-3" role="status" aria-label="Loading log">
          {Array.from({ length: 14 }, (_, i) => (
            <Skeleton key={i} className={cx("h-3", i % 3 === 0 ? "w-11/12" : i % 3 === 1 ? "w-3/4" : "w-5/6")} />
          ))}
        </div>
      ) : total === 0 ? (
        <EmptyState title="No log lines" description={service ? `${service} has not logged anything in the last two days.` : "The journal is empty."} />
      ) : (
        <>
          {/* The order is said once, under the newest line. */}
          <div className="num mb-1.5 px-1 text-xs text-fg-3">
            <span>
              {terms.length > 0 ? `${matching} of ${total} lines match` : `Last ${total} lines`}
              {state.truncated ? " · log too long, newest lines may be missing" : ""}
            </span>
          </div>
          {matching === 0 ? (
            <EmptyState icon={<SearchX size={22} aria-hidden />} title="No line matches" description="The filter looks at the lines already loaded." />
          ) : (
            <div
              role="log"
              tabIndex={wrap ? -1 : 0} // sideways scrolling: keep it reachable with Tab
              aria-label={service ? `${service} log` : "System journal"}
              className="-mx-gutter select-text overflow-x-auto border-y border-line bg-surface py-1.5 font-mono text-11 leading-[17px] sm:mx-0 sm:rounded-card sm:border-x"
            >
              <div className={wrap ? undefined : "w-max min-w-full"}>
                {state.blocks.map((b, i) => (
                  <Block key={b.key} block={b} prevDate={i === 0 ? undefined : lastDate(state.blocks[i - 1])} terms={terms} wrap={wrap} />
                ))}
              </div>
            </div>
          )}
          <div className="num mt-2 flex items-center justify-between gap-3 px-1 text-xs text-fg-3">
            <span>
              {follow ? "Following · " : ""}
              <Freshness updatedAt={state.updatedAt} />
            </span>
            <span>newest at the bottom</span>
          </div>
        </>
      )}
      {away && state.status === "ready" && total > 0 && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--spacing-nav-outer)+var(--sab)+12px)] z-20 flex justify-end px-gutter wide:bottom-6"
          style={pills ? { marginBottom: pills * 64 } : undefined}
        >
          <IconButton
            label="Jump to the newest lines"
            variant="surface"
            icon={<ArrowDownToLine size={20} />}
            className="pointer-events-auto shadow-pop"
            onClick={() => {
              stick.current = true;
              toBottom();
            }}
          />
        </div>
      )}
    </>
  );
}
