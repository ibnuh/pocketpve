/** A block of log lines, in the DOM only while it is near the screen. */
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { HEAD_LINES } from "../../../../server/src/log-read.ts";
import { cx } from "../../lib/cx.ts";
import type { LineLevel } from "./log-text.ts";

/** Lines per chunk. Only chunks near the viewport are in the DOM, so a log of tens of
 *  thousands of lines costs a few hundred nodes plus one spacer per off-screen chunk. */
export const CHUNK = HEAD_LINES;
const LINE_PX = 18;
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
  lines: readonly (string | undefined)[];
  /** False while its lines are still on their way: only their room is there. */
  here: boolean;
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

export const LogChunk = memo(function LogChunk({
  lines,
  here,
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

  const show = here && (near || eager);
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
