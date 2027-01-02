/** The lines of a log, in blocks that are in the page only while they are near the screen. */
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import { cx } from "../../lib/cx.ts";
import type { TaskLog } from "../../lib/task-queries.ts";
import type { LineLevel } from "./log-text.ts";
import { blocksWithin, CHUNK, LINE_PX, MARGIN_PX, pieces } from "./log-window.ts";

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

interface Look {
  lines: TaskLog["lines"];
  levels: readonly LineLevel[];
  /** Optional index mapping when filtered. Absent in full-log mode. */
  indices: readonly number[] | undefined;
  wrap: boolean;
  showLineNums: boolean;
  gutterCh: number;
  needle: string;
  highlightLine: number | null;
}

interface BlockProps extends Look {
  block: number;
  start: number;
  /** Exclusive. For the last (growing) block this changes as lines arrive. */
  end: number;
  onHeight: (block: number, px: number) => void;
  /** Of the window: a wrapped line has another height in another width. */
  width: number;
}

const Block = memo(function Block({ lines, levels, indices, block, start, end, wrap, showLineNums, gutterCh, needle, highlightLine, onHeight }: BlockProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => onHeight(block, ref.current!.offsetHeight));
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

export interface LogLinesProps extends Look {
  /** Lines to show: of `indices` when filtered, else of the log. */
  count: number;
  gap: TaskLog["gap"];
  /** Draw the newest lines wherever the screen is: it follows them. */
  followed: boolean;
  /** `update()` draws what is near the screen now, after a scroll that must not show empty space. */
  handle: Ref<{ update: () => void }>;
}

export function LogLines({ count, gap, followed, handle, ...look }: LogLinesProps) {
  const { indices, highlightLine, wrap, showLineNums } = look;
  const ref = useRef<HTMLDivElement>(null);
  const blocks = Math.ceil(count / CHUNK);
  const [width, setWidth] = useState(window.innerWidth);
  /** As measured while a block was drawn. Other lines, or lines drawn another way, have other heights. */
  const heights = useRef({ of: [] as number[], indices, wrap, showLineNums, width });
  const h = heights.current;
  if (h.indices !== indices || h.wrap !== wrap || h.showLineNums !== showLineNums || h.width !== width) heights.current = { of: [], indices, wrap, showLineNums, width };
  const onHeight = useCallback((block: number, px: number) => void (heights.current.of[block] = px), []);
  const heightOf = (b: number) => heights.current.of[b] ?? Math.min(CHUNK, count - b * CHUNK) * LINE_PX;

  const [near, setNear] = useState<[number, number]>(() => [0, Math.ceil((window.innerHeight + MARGIN_PX) / LINE_PX / CHUNK)]);
  const update = () => {
    const top = ref.current?.getBoundingClientRect().top;
    if (top === undefined) return;
    const next = blocksWithin(blocks, heightOf, -top - MARGIN_PX, window.innerHeight - top + MARGIN_PX);
    setNear((now) => (now[0] === next[0] && now[1] === next[1] ? now : next));
  };
  const latest = useRef(update);
  latest.current = update;
  useImperativeHandle(handle, () => ({ update: () => latest.current() }), []);
  useLayoutEffect(update, [count, indices, wrap, showLineNums, width]);
  useEffect(() => {
    const onScroll = () => latest.current();
    const onResize = () => {
      setWidth(window.innerWidth);
      onScroll();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const at = highlightLine === null ? -1 : indices ? indices.indexOf(highlightLine) : highlightLine;
  const highlighted = at < 0 ? -1 : Math.floor(at / CHUNK);
  const drawn = (b: number) =>
    ((b >= near[0] && b < near[1]) || b === highlighted || (followed && b === blocks - 1)) &&
    // Lines still on their way: only their room is there.
    (!gap || indices !== undefined || (b + 1) * CHUNK <= gap.from || b * CHUNK >= gap.to);
  return (
    <div ref={ref}>
      {pieces(blocks, heightOf, drawn).map((p) =>
        "room" in p ? (
          <div key={p.key} style={{ height: p.room }} aria-hidden />
        ) : (
          <Block key={p.block} {...look} block={p.block} start={p.block * CHUNK} end={Math.min(count, (p.block + 1) * CHUNK)} onHeight={onHeight} width={width} />
        ),
      )}
    </div>
  );
}
