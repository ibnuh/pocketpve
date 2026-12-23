import { ArrowDownToLine, Copy, TextWrap } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../../lib/cx.ts";
import { errorMessage } from "../../lib/api.ts";
import type { TaskLog } from "../../lib/task-queries.ts";
import { toast } from "../../lib/toast.ts";
import { copyText } from "../console/clipboard.ts";
import { Button, Skeleton } from "../ui/index.ts";

/** Lines per chunk. Only chunks near the viewport are in the DOM, so a log of tens of
 *  thousands of lines costs a few hundred nodes plus one spacer per off-screen chunk. */
const CHUNK = 200;
const LINE_PX = 18;
const WRAP_KEY = "pp-log-wrap";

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

interface ChunkProps {
  lines: readonly string[];
  start: number;
  /** Exclusive. For the last (growing) chunk this changes as lines arrive. */
  end: number;
  wrap: boolean;
  eager: boolean;
}

const LogChunk = memo(function LogChunk({ lines, start, end, wrap, eager }: ChunkProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(eager);
  const height = useRef<number | undefined>(undefined);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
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
  for (let i = start; i < end; i++) {
    const text = lines[i] ?? "";
    const level = lineLevel(text);
    rows.push(
      <div
        key={i}
        data-level={level}
        className={cx(
          "min-h-[18px] border-l-2 pl-2 pr-3",
          wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
          level === "error"
            ? "border-err bg-err-soft text-err"
            : level === "warn"
              ? "border-warn bg-warn-soft text-warn"
              : "border-transparent",
        )}
      >
        {text || " "}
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

export interface LogViewerProps {
  log: TaskLog;
  /** The task is still running: follow the end of the log. */
  running: boolean;
}

/** Task log: monospace, wrap toggle, error/warning highlighting, copy, and "follow the
 *  end" while the task runs (released as soon as the user scrolls up). The document
 *  scrolls, as on every other page. */
export function LogViewer({ log, running }: LogViewerProps) {
  const { lines, count } = log;
  const [wrap, setWrap] = useState(readWrap);
  const [bottom, setBottom] = useState(true);
  // Follow only tasks that were seen running: opening an old log must not jump to its end.
  const follow = useRef(running);
  const sawRunning = useRef(running);
  if (running && !sawRunning.current) {
    sawRunning.current = true;
    follow.current = true;
  }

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
    if (sawRunning.current && follow.current && count > 0) toEnd(false);
    else setBottom(atBottom());
  }, [count, toEnd]);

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

  const copyAll = async () => {
    const ok = await copyText(lines.join("\n"));
    if (ok) toast(`Copied ${count.toLocaleString()} ${count === 1 ? "line" : "lines"}`, { tone: "ok" });
    else toast("Copy is not available", { tone: "error", detail: "This browser blocks clipboard access on this page. Select the text instead." });
  };

  const chunks = Math.ceil(count / CHUNK);
  const showJump = !bottom && count > 0;

  return (
    <section aria-label="Task log">
      <div className="sticky top-[calc(var(--spacing-header)+var(--sat))] z-20 flex h-11 items-center gap-1 border-b border-line bg-bg/90 pl-gutter pr-1 backdrop-blur-md">
        <h2 className="min-w-0 flex-1 truncate text-xs font-semibold uppercase tracking-[0.08em] text-fg-2">
          Log
          <span className="num ml-2 font-medium normal-case tracking-normal text-fg-3">
            {log.loading ? "loading…" : `${count.toLocaleString()} ${count === 1 ? "line" : "lines"}`}
            {log.capped ? "+" : ""}
          </span>
          {log.tailing && running && (
            <span className="ml-2 inline-flex items-center gap-1.5 normal-case tracking-normal text-accent" role="status">
              <span className="relative flex size-2" aria-hidden>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-accent" />
              </span>
              live
            </span>
          )}
        </h2>
        {showJump && (
          <button
            type="button"
            onClick={() => {
              follow.current = sawRunning.current;
              toEnd(false);
            }}
            className="relative inline-flex h-9 shrink-0 animate-fade-in items-center gap-1.5 rounded-full bg-accent px-3 text-13 font-medium text-accent-fg before:absolute before:-inset-y-1 before:inset-x-0"
          >
            <ArrowDownToLine size={15} aria-hidden />
            {running ? "Jump to latest" : "End"}
          </button>
        )}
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
          aria-label="Copy the whole log"
          title="Copy the whole log"
          disabled={count === 0}
          onClick={() => void copyAll()}
          className="inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-2 active:bg-surface-2 disabled:opacity-40"
        >
          <Copy size={18} aria-hidden />
        </button>
      </div>

      {log.loading && count === 0 ? (
        <div className="space-y-2 px-gutter py-3" role="status" aria-label="Loading log">
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : count === 0 && !log.error ? (
        <p className="px-gutter py-6 text-center text-13 text-fg-3">{running ? "No output yet…" : "This task produced no output."}</p>
      ) : (
        <div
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
                start={start}
                end={last ? count : start + CHUNK}
                wrap={wrap}
                eager={c === 0 || (last && running)}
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
