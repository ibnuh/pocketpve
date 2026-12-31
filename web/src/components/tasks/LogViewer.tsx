import { AlertCircle, ArrowDown, ArrowDownToLine, Copy, Download, Hash, Search, TextWrap, X } from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { errorMessage } from "../../lib/api.ts";
import { DESK_QUERY } from "../../lib/media.ts";
import type { TaskLog } from "../../lib/task-queries.ts";
import { saveBlob } from "../../lib/save-blob.ts";
import { toast } from "../../lib/toast.ts";
import { copyText } from "../console/clipboard.ts";
import { Button, Skeleton } from "../ui/index.ts";

/** Lines per chunk. Only chunks near the viewport are in the DOM, so a log of tens of
 *  thousands of lines costs a few hundred nodes plus one spacer per off-screen chunk. */
const CHUNK = 200;
const LINE_PX = 18;
const WRAP_KEY = "pp-log-wrap";
const LINE_NUMS_KEY = "pp-log-linenums";

export type LineLevel = "error" | "warn" | undefined;

const ERROR_RE = /\b(?:error|errors|failed|failure|fatal|abort(?:ed|ing)?|cannot|can't|unable to|no such|denied|timed? ?out|panic)\b/i;
const WARN_RE = /\bwarn(?:ing|ings)?\b/i;
const NOT_ERROR_RE = /\b(?:0 errors|no errors|errors: 0|without errors)\b/i;

/** Heuristic: does this log line look like a problem? (PVE logs are plain text.) */
export function lineLevel(text: string): LineLevel {
  if (text.length > 2000) text = text.slice(0, 2000);
  if (WARN_RE.test(text)) return "warn";
  if (ERROR_RE.test(text) && !NOT_ERROR_RE.test(text)) return "error";
  return undefined;
}

const newStats = (lines: readonly string[]) => ({
  lines,
  levels: [] as LineLevel[],
  errorIndices: [] as number[],
  problemIndices: [] as number[],
});

/** The log as copied text. Without control characters (but newline and tab): a guest or a
 *  script can put them in a line, and pasted into a terminal they act as keys. */
export function copyableText(lines: readonly string[]): string {
  return lines.join("\n").replace(/(?![\n\t])\p{Cc}/gu, "");
}

/** What the toast says after a copy or a download. A capped log is only its start, and the
 *  part that says why a task failed is at the end. */
export function takenText(verb: "Copied" | "Downloaded", count: number, capped: boolean): string {
  return `${verb} ${capped ? "the first " : ""}${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"}${capped ? ", not the whole log" : ""}`;
}

function renderHighlighted(text: string, needle: string): ReactNode {
  if (!text) return " ";
  if (!needle) return text;
  const lower = text.toLowerCase();
  const len = needle.length;
  let pos = lower.indexOf(needle);
  if (pos === -1) return text;

  const parts: ReactNode[] = [];
  let cursor = 0;
  let k = 0;
  while (pos !== -1 && k < 64) {
    if (pos > cursor) parts.push(text.slice(cursor, pos));
    parts.push(
      <mark key={k++} className="rounded-[2px] bg-accent-soft px-0.5 text-fg">
        {text.slice(pos, pos + len)}
      </mark>,
    );
    cursor = pos + len;
    pos = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

interface ChunkProps {
  lines: readonly string[];
  levels: readonly LineLevel[];
  /** Optional index mapping when filtered. Absent in full-log mode. */
  indices: readonly number[] | undefined;
  start: number;
  /** Exclusive. For the last (growing) chunk this changes as lines arrive. */
  end: number;
  wrap: boolean;
  showLineNums: boolean;
  gutterCh: number;
  needle: string;
  highlightLine: number | null;
  eager: boolean;
}

const LogChunk = memo(function LogChunk({
  lines,
  levels,
  indices,
  start,
  end,
  wrap,
  showLineNums,
  gutterCh,
  needle,
  highlightLine,
  eager,
}: ChunkProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(eager);
  const height = useRef<number | undefined>(undefined);
  const prevIndices = useRef(indices);
  if (prevIndices.current !== indices) {
    prevIndices.current = indices;
    height.current = undefined;
  }

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), {
      rootMargin: "1500px 0px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const show = near || eager;
  useLayoutEffect(() => {
    if (show && ref.current) height.current = ref.current.offsetHeight;
  });

  if (!show) {
    return <div ref={ref} style={{ height: height.current ?? (end - start) * LINE_PX }} aria-hidden />;
  }
  const rows = [];
  for (let k = start; k < end; k++) {
    const origIdx = indices ? indices[k]! : k;
    const text = lines[origIdx] ?? "";
    const level = levels[origIdx];
    const isHighlighted = highlightLine === origIdx;
    const content = renderHighlighted(text, needle);
    rows.push(
      <div
        key={origIdx}
        data-line={origIdx}
        data-level={level}
        className={cx(
          "min-h-[18px] border-l-2 pl-2 pr-3 transition-colors",
          showLineNums ? "flex items-start" : wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
          level === "error"
            ? "border-err bg-err-soft text-err"
            : level === "warn"
              ? "border-warn bg-warn-soft text-warn"
              : "border-transparent",
          isHighlighted && "ring-1 ring-inset ring-err",
        )}
      >
        {showLineNums ? (
          <>
            <span
              aria-hidden
              className="num shrink-0 select-none pr-2.5 text-right text-fg-3"
              style={{ minWidth: `${gutterCh}ch` }}
            >
              {origIdx + 1}
            </span>
            <span className={cx("min-w-0 flex-1", wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre")}>
              {content}
            </span>
          </>
        ) : (
          content
        )}
      </div>,
    );
  }
  return (
    <div ref={ref} className={wrap ? undefined : "w-max min-w-full"}>
      {rows}
    </div>
  );
});

function atBottom(): boolean {
  const doc = document.documentElement;
  return window.innerHeight + window.scrollY >= doc.scrollHeight - 56;
}

function readWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) !== "0";
  } catch {
    return true;
  }
}

function readLineNums(): boolean {
  try {
    const saved = localStorage.getItem(LINE_NUMS_KEY);
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch {
    // private mode
  }
  return window.matchMedia(DESK_QUERY).matches;
}

export interface LogViewerProps {
  log: TaskLog;
  /** The task is still running: follow the end of the log. */
  running: boolean;
}

/** Task log: monospace, wrap toggle, line numbers, search, error/warning filtering and
 *  jump-to-error, copy, download, and "follow the end" while the task runs (released as
 *  soon as the user scrolls up). The document scrolls, as on every other page. */
export function LogViewer({ log, running }: LogViewerProps) {
  const { lines, count } = log;
  const [wrap, setWrap] = useState(readWrap);
  const [showLineNums, setShowLineNums] = useState(readLineNums);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const needle = searchOpen ? deferredQuery.trim().toLowerCase() : "";
  const [bottom, setBottom] = useState(true);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const [jumpToken, setJumpToken] = useState(0);

  const stickyRef = useRef<HTMLDivElement>(null);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const errorCursorRef = useRef(-1);
  const highlightTimerRef = useRef<number | undefined>(undefined);

  // Follow only tasks that were seen running: opening an old log must not jump to its end.
  const follow = useRef(running);
  const sawRunning = useRef(running);
  if (running && !sawRunning.current) {
    sawRunning.current = true;
    follow.current = true;
  }

  // Classify each line once, when it arrives. The arrays only grow and stay the same objects, so
  // a poll of a running task redraws the last chunk, not every chunk near the screen.
  const classified = useRef<ReturnType<typeof newStats>>(undefined);
  const stats = useMemo(() => {
    let s = classified.current;
    if (!s || s.lines !== lines || s.levels.length > count) s = classified.current = newStats(lines);
    for (let i = s.levels.length; i < count; i++) {
      const lvl = lineLevel(lines[i] ?? "");
      s.levels.push(lvl);
      if (lvl === "error") s.errorIndices.push(i);
      if (lvl) s.problemIndices.push(i);
    }
    return s;
  }, [lines, count]);

  const errorCount = stats.errorIndices.length;
  const problemCount = stats.problemIndices.length;
  const warnCount = problemCount - errorCount;
  const activeErrorsOnly = errorsOnly && problemCount > 0;
  const filtering = activeErrorsOnly || needle.length > 0;

  const visibleIndices = useMemo(() => {
    const base = activeErrorsOnly ? stats.problemIndices : null;
    if (!needle) return base ?? undefined;
    const out: number[] = [];
    if (base) {
      for (let i = 0; i < base.length; i++) {
        const idx = base[i]!;
        if ((lines[idx] ?? "").toLowerCase().includes(needle)) out.push(idx);
      }
    } else {
      for (let i = 0; i < count; i++) {
        if ((lines[i] ?? "").toLowerCase().includes(needle)) out.push(i);
      }
    }
    return out;
  }, [activeErrorsOnly, stats.problemIndices, needle, lines, count]);

  const visibleCount = visibleIndices ? visibleIndices.length : count;

  // Error positions within the currently visible list (for cycling Jump to error).
  const jumpableErrors = useMemo(
    () => (visibleIndices ? visibleIndices.filter((i) => stats.levels[i] === "error") : stats.errorIndices),
    // `count`: these arrays grow in place.
    [visibleIndices, stats.errorIndices, stats.levels, count],
  );

  // Reset cycle cursor whenever the visible error list changes length.
  useEffect(() => {
    errorCursorRef.current = -1;
  }, [jumpableErrors.length]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onScroll = () => {
      const b = atBottom();
      setBottom(b);
      if (sawRunning.current) follow.current = b;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    onScroll();
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  const toEnd = useCallback((smooth: boolean) => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: smooth ? "smooth" : "instant" });
  }, []);

  useLayoutEffect(() => {
    if (sawRunning.current && follow.current && count > 0 && !filtering) toEnd(false);
    else setBottom(atBottom());
  }, [count, filtering, toEnd]);

  // After Jump to error forces its target chunk eager, scroll smoothly to that line.
  useEffect(() => {
    if (jumpToken === 0 || highlightLine === null) return;
    const el = logContainerRef.current?.querySelector<HTMLElement>(`[data-line="${highlightLine}"]`);
    if (!el) return;
    const stickyBottom = stickyRef.current?.getBoundingClientRect().bottom ?? 110;
    const top = window.scrollY + el.getBoundingClientRect().top - stickyBottom - 16;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, [jumpToken, highlightLine]);

  const toggleWrap = () => {
    setWrap((w) => {
      try {
        localStorage.setItem(WRAP_KEY, w ? "0" : "1");
      } catch {
        // private mode
      }
      return !w;
    });
  };

  const toggleLineNums = () => {
    setShowLineNums((v) => {
      try {
        localStorage.setItem(LINE_NUMS_KEY, v ? "0" : "1");
      } catch {
        // private mode
      }
      return !v;
    });
  };

  const toggleSearch = () => {
    setSearchOpen((open) => {
      if (open) setQuery("");
      return !open;
    });
  };

  const jumpToError = () => {
    if (jumpableErrors.length === 0) return;
    follow.current = false;
    const nextIdx = (errorCursorRef.current + 1) % jumpableErrors.length;
    errorCursorRef.current = nextIdx;
    const target = jumpableErrors[nextIdx]!;
    setHighlightLine(target);
    setJumpToken((t) => t + 1);
    if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightLine(null);
      highlightTimerRef.current = undefined;
    }, 1800);
  };

  const copyAll = async () => {
    const ok = await copyText(copyableText(lines));
    if (ok) toast(takenText("Copied", count, log.capped), { tone: "ok" });
    else toast("Copy is not available", { tone: "error", detail: "This browser blocks clipboard access on this page. Select the text instead." });
  };

  const downloadLog = () => {
    const text = lines.slice(0, count).join("\n") + "\n";
    saveBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), "task-log.txt");
    toast(takenText("Downloaded", count, log.capped), { tone: "ok" });
  };

  const chunks = Math.ceil(visibleCount / CHUNK);
  const showJump = !bottom && visibleCount > 0;
  const showSubBar = problemCount > 0 || showJump;
  const gutterCh = Math.max(2, String(count).length);

  // Determine which chunk contains the highlighted error line so we can mount it eagerly.
  let highlightChunk = -1;
  if (highlightLine !== null) {
    const pos = visibleIndices ? visibleIndices.indexOf(highlightLine) : highlightLine;
    if (pos >= 0) highlightChunk = Math.floor(pos / CHUNK);
  }

  const problemTitle = [
    errorCount > 0 ? `${errorCount.toLocaleString()} ${errorCount === 1 ? "error" : "errors"}` : null,
    warnCount > 0 ? `${warnCount.toLocaleString()} ${warnCount === 1 ? "warning" : "warnings"}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    // At desk a panel down to the foot of the window, however short the log.
    <section aria-label="Task log" className="desk:flex desk:min-h-[calc(100dvh-var(--spacing-header)-var(--sat)-2.5rem)] desk:flex-col desk:rounded-card desk:border desk:border-line desk:bg-surface">
      <div
        ref={stickyRef}
        className="sticky top-[calc(var(--spacing-header)+var(--sat))] z-20 border-b border-line bg-bg/90 backdrop-blur-md desk:rounded-t-card desk:bg-surface/95"
      >
        <div className="flex h-11 items-center gap-0.5 pl-gutter pr-1">
          {/* Two lines on a phone: beside five 44 px buttons one line is cut off. */}
          <h2 className="flex min-w-0 flex-1 flex-col text-14 font-semibold leading-tight text-fg sm:flex-row sm:items-baseline sm:gap-2">
            Log
            <span className="flex items-center gap-2 whitespace-nowrap">
              <span className="num text-xs font-medium text-fg-3 sm:text-14">
                {log.loading ? "loading…" : `${count.toLocaleString()} ${count === 1 ? "line" : "lines"}`}
                {log.capped ? "+" : ""}
              </span>
              {log.tailing && running && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent sm:text-14" role="status">
                  <span className="size-2 rounded-full bg-accent" aria-hidden />
                  live
                </span>
              )}
            </span>
          </h2>
          <button
            type="button"
            aria-expanded={searchOpen}
            aria-label="Search log"
            title="Search log"
            disabled={count === 0}
            onClick={toggleSearch}
            className={cx(
              "inline-flex size-touch shrink-0 items-center justify-center rounded-control transition-colors disabled:opacity-40",
              searchOpen ? "text-accent" : "text-fg-3",
            )}
          >
            <span className={cx("flex size-8 items-center justify-center rounded-control", searchOpen && "bg-accent-soft")}>
              <Search size={18} aria-hidden />
            </span>
          </button>
          <button
            type="button"
            aria-pressed={showLineNums}
            aria-label="Toggle line numbers"
            title="Toggle line numbers"
            onClick={toggleLineNums}
            className={cx(
              "inline-flex size-touch shrink-0 items-center justify-center rounded-control transition-colors",
              showLineNums ? "text-accent" : "text-fg-3",
            )}
          >
            <span className={cx("flex size-8 items-center justify-center rounded-control", showLineNums && "bg-accent-soft")}>
              <Hash size={18} aria-hidden />
            </span>
          </button>
          <button
            type="button"
            aria-pressed={wrap}
            aria-label="Wrap long lines"
            title="Wrap long lines"
            onClick={toggleWrap}
            className={cx(
              "inline-flex size-touch shrink-0 items-center justify-center rounded-control transition-colors",
              wrap ? "text-accent" : "text-fg-3",
            )}
          >
            <span className={cx("flex size-8 items-center justify-center rounded-control", wrap && "bg-accent-soft")}>
              <TextWrap size={18} aria-hidden />
            </span>
          </button>
          <button
            type="button"
            aria-label={log.capped ? "Copy the loaded lines" : "Copy the whole log"}
            title={log.capped ? "Copy the loaded lines" : "Copy the whole log"}
            disabled={count === 0}
            onClick={() => void copyAll()}
            className="inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-2 active:bg-surface-2 disabled:opacity-40"
          >
            <Copy size={18} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={log.capped ? "Download the loaded lines" : "Download log"}
            title={log.capped ? "Download the loaded lines" : "Download log"}
            disabled={count === 0}
            onClick={downloadLog}
            className="inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-2 active:bg-surface-2 disabled:opacity-40"
          >
            <Download size={18} aria-hidden />
          </button>
        </div>

        {showSubBar && (
          <div className="flex flex-wrap items-center gap-2 border-t border-line/60 px-gutter py-1.5">
            {problemCount > 0 && (
              <button
                type="button"
                aria-pressed={activeErrorsOnly}
                aria-label={`Filter to ${problemTitle}`}
                title={problemTitle}
                onClick={() => setErrorsOnly((v) => !v)}
                className={cx(
                  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors before:absolute before:-inset-y-1.5 before:inset-x-0",
                  activeErrorsOnly
                    ? errorCount > 0
                      ? "border-err bg-err-soft text-err"
                      : "border-warn bg-warn-soft text-warn"
                    : errorCount > 0
                      ? "border-line bg-surface text-err hover:bg-surface-2"
                      : "border-line bg-surface text-warn hover:bg-surface-2",
                )}
              >
                <AlertCircle size={14} aria-hidden />
                <span>{errorCount > 0 ? "Errors" : "Warnings"}</span>
                <span className="num opacity-80">{problemCount.toLocaleString()}</span>
              </button>
            )}
            {jumpableErrors.length > 0 && (
              <button
                type="button"
                onClick={jumpToError}
                className="relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg before:absolute before:-inset-y-1.5 before:inset-x-0"
              >
                <ArrowDown size={14} aria-hidden />
                <span>Jump to error</span>
              </button>
            )}
            {showJump && (
              <button
                type="button"
                onClick={() => {
                  follow.current = sawRunning.current;
                  toEnd(false);
                }}
                className="relative ml-auto inline-flex h-8 shrink-0 animate-fade-in items-center gap-1.5 rounded-full bg-accent px-3 text-xs font-medium text-accent-fg before:absolute before:-inset-y-1.5 before:inset-x-0"
              >
                <ArrowDownToLine size={14} aria-hidden />
                {running ? "Jump to latest" : "End"}
              </button>
            )}
          </div>
        )}

        {searchOpen && (
          <div className="flex items-center gap-2 border-t border-line/60 px-gutter py-1.5">
            <div className="relative flex min-w-0 flex-1 items-center rounded-control border border-line bg-surface-2 px-2.5 focus-within:border-accent">
              <Search size={15} aria-hidden className="shrink-0 text-fg-3" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    if (query) setQuery("");
                    else setSearchOpen(false);
                  }
                }}
                placeholder="Search log lines..."
                aria-label="Search log lines"
                className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-base text-fg placeholder:text-fg-3 focus:outline-none desk:text-13"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                  className="relative inline-flex size-7 shrink-0 items-center justify-center rounded-control text-fg-3 hover:text-fg before:absolute before:-inset-2"
                >
                  <X size={15} aria-hidden />
                </button>
              )}
            </div>
            {needle && (
              <span className="num shrink-0 text-xs text-fg-3" role="status" aria-live="polite">
                {visibleCount === 0
                  ? "No matches"
                  : `${visibleCount.toLocaleString()} ${visibleCount === 1 ? "match" : "matches"}`}
              </span>
            )}
            <button
              type="button"
              aria-label="Close search"
              title="Close search"
              onClick={() => {
                setQuery("");
                setSearchOpen(false);
              }}
              className="inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-3 hover:text-fg"
            >
              <X size={18} aria-hidden />
            </button>
          </div>
        )}
      </div>

      {log.loading && count === 0 ? (
        <div className="space-y-2 px-gutter py-3" role="status" aria-label="Loading log">
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : count === 0 && !log.error ? (
        <p className="px-gutter py-6 text-center text-13 text-fg-3">{running ? "No output yet…" : "This task produced no output."}</p>
      ) : visibleCount === 0 ? (
        <div className="flex flex-col items-center gap-2 px-gutter py-8 text-center">
          <p className="text-13 text-fg-2">
            {needle ? `No log lines match "${deferredQuery.trim()}".` : "No matching log lines."}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setQuery("");
              setErrorsOnly(false);
            }}
          >
            Clear filter
          </Button>
        </div>
      ) : (
        <div
          ref={logContainerRef}
          tabIndex={wrap ? -1 : 0} // sideways scrolling: keep it reachable with Tab
          className={cx("select-text bg-surface py-1.5 font-mono text-xs leading-[18px] text-fg", !wrap && "overflow-x-auto")}
          data-testid="task-log"
          data-wrap={wrap}
        >
          {Array.from({ length: chunks }, (_, c) => {
            const start = c * CHUNK;
            const last = c === chunks - 1;
            return (
              <LogChunk
                key={c}
                lines={lines}
                levels={stats.levels}
                indices={visibleIndices}
                start={start}
                end={last ? visibleCount : start + CHUNK}
                wrap={wrap}
                showLineNums={showLineNums}
                gutterCh={gutterCh}
                needle={needle}
                highlightLine={highlightLine}
                eager={c === 0 || (last && running) || highlightChunk === c}
              />
            );
          })}
        </div>
      )}

      {log.error ? (
        <div className="flex items-center justify-between gap-3 border-t border-line px-gutter py-3">
          <p className="min-w-0 text-13 text-err">Could not load the log: {errorMessage(log.error)}</p>
          <Button size="sm" onClick={log.retry}>
            Retry
          </Button>
        </div>
      ) : null}
      {log.capped && (
        <div className="space-y-2 border-t border-line px-gutter py-3 text-center">
          <p className="num text-xs text-fg-2">Showing the first {count.toLocaleString()} lines of a longer log.</p>
          <Button full onClick={log.loadMore}>
            Load more lines
          </Button>
        </div>
      )}
    </section>
  );
}
