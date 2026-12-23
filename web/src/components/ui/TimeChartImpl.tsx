import { useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import { DASH, binaryTicks, formatBytesTick } from "../../lib/format.ts";
import { useColorKey } from "../../lib/theme.ts";
import type { TimeChartProps } from "./TimeChart.tsx";

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const fullFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const syncPool = new Map<string, uPlot.SyncPubSub>();

function getSync(key: string): uPlot.SyncPubSub {
  let pubSub = syncPool.get(key);
  if (!pubSub) {
    pubSub = uPlot.sync(key);
    syncPool.set(key, pubSub);
  }
  return pubSub;
}

export default function TimeChartImpl({
  x,
  y,
  series,
  format,
  yUnit,
  yMin = 0,
  yMax,
  height = 180,
  label,
  syncKey,
  showSummary = true,
}: TimeChartProps) {
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | undefined>(undefined);
  const theme = useColorKey(); // rebuild with the new colours on any palette, mode or accent change
  const [idx, setIdx] = useState<number | null>(null);
  const formatRef = useRef(format);
  formatRef.current = format;

  const data = useMemo(
    () => [x, ...y.map((s) => s.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null)))] as uPlot.AlignedData,
    [x, y],
  );
  const dataRef = useRef(data);
  dataRef.current = data;
  const seriesKey = series.map((s) => `${s.label}:${s.color ?? ""}:${s.fill ? 1 : 0}:${s.dash ? 1 : 0}`).join("|");

  // (Re)build when structure, theme or sync group changes; data updates go through setData below.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const grid = cssVar("--line");
    const axis = cssVar("--fg-3");
    const font = `11px ${cssVar("--font-sans") || "system-ui, sans-serif"}`;
    const span = () => {
      const xs = dataRef.current[0];
      return xs.length > 1 ? (xs[xs.length - 1] ?? 0) - (xs[0] ?? 0) : 0;
    };

    // Byte axes: ticks on powers of two, as many as fit the plot (one per 32 px).
    const maxTicks = Math.max(2, Math.floor((height - 32) / 32));
    const tickLabel = yUnit
      ? (v: number) => `${formatBytesTick(v)}${yUnit === "bytes/s" ? "/s" : ""}`
      : (v: number) => formatRef.current(v);

    const sync = syncKey ? getSync(syncKey) : undefined;

    const opts: uPlot.Options = {
      width: Math.max(120, el.clientWidth),
      height,
      padding: [8, 28, 0, 0],
      legend: { show: false },
      cursor: {
        y: false,
        drag: { x: false, y: false },
        points: { size: 9 },
        ...(syncKey ? { sync: { key: syncKey, setSeries: true, scales: ["x", null] } } : {}),
      },
      scales: {
        x: { time: true },
        y: {
          range: (_u, _min, max) => {
            if (yUnit) return [yMin, yMax ?? binaryTicks(max, maxTicks).max];
            return [yMin, yMax ?? (max > yMin ? max * 1.1 : yMin + 1)];
          },
        },
      },
      axes: [
        {
          stroke: axis,
          font,
          size: 24,
          gap: 4,
          grid: { show: false },
          ticks: { show: false },
          space: 84,
          values: (_u, splits) =>
            splits.map((s) => (span() > 2 * 86400 ? dayFmt.format(s * 1000) : timeFmt.format(s * 1000))),
        },
        {
          stroke: axis,
          font,
          size: (_u, values) => {
            const longest = (values ?? []).reduce((m, v) => Math.max(m, v.length), 0);
            return Math.max(36, longest * 6.5 + 10);
          },
          gap: 6,
          grid: { stroke: grid, width: 1 },
          ticks: { show: false },
          space: 36,
          ...(yUnit
            ? {
                splits: (_u: uPlot, _i: number, min: number, max: number) => {
                  const { step } = binaryTicks(max, maxTicks);
                  const out: number[] = [];
                  for (let v = Math.ceil(min / step) * step; v <= max + step / 1e6; v += step) out.push(v);
                  return out;
                },
              }
            : {}),
          values: (_u, splits) => splits.map((s) => tickLabel(s)),
        },
      ],
      series: [
        {},
        ...series.map((s, i) => {
          const color = cssVar(`--chart-${s.color ?? ((i % 4) + 1)}`);
          const out: uPlot.Series = {
            label: s.label,
            stroke: color,
            width: 2,
            spanGaps: false,
            points: { show: false },
          };
          if (s.fill) out.fill = `color-mix(in srgb, ${color} 14%, transparent)`;
          if (s.dash) out.dash = [6, 4];
          return out;
        }),
      ],
      hooks: {
        setCursor: [(u) => setIdx(u.cursor.idx ?? null)],
      },
    };

    const u = new uPlot(opts, dataRef.current, el);
    plot.current = u;

    // uPlot only follows the mouse: map touches onto its cursor. Horizontal moves scrub,
    // vertical moves keep scrolling the page (touch-action: pan-y on the overlay).
    const over = u.over;
    over.style.touchAction = "pan-y";
    const setCursor = (left: number, top: number) => {
      // uPlot's runtime setCursor accepts a 3rd `_pub` arg (omitted from uPlot.d.ts)
      // so touch scrubbing broadcasts to synced sibling charts.
      (u.setCursor as (pos: { left: number; top: number }, fire?: boolean, pub?: boolean) => void)(
        { left, top },
        true,
        Boolean(syncKey),
      );
    };
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      const r = over.getBoundingClientRect();
      setCursor(Math.min(r.width, Math.max(0, t.clientX - r.left)), r.height / 2);
    };
    const end = () => setCursor(-10, -10);
    over.addEventListener("touchstart", move, { passive: true });
    over.addEventListener("touchmove", move, { passive: true });
    over.addEventListener("touchend", end);
    over.addEventListener("touchcancel", end);

    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      if (w > 0 && w !== u.width) u.setSize({ width: w, height });
    });
    ro.observe(el);

    return () => {
      over.removeEventListener("touchstart", move);
      over.removeEventListener("touchmove", move);
      over.removeEventListener("touchend", end);
      over.removeEventListener("touchcancel", end);
      ro.disconnect();
      u.destroy();
      if (sync && syncKey) {
        sync.unsub(u);
        if (sync.plots.length === 0) syncPool.delete(syncKey);
      }
      plot.current = undefined;
      setIdx(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, height, yMin, yMax, yUnit, seriesKey, syncKey]);

  useEffect(() => {
    plot.current?.setData(data);
  }, [data]);

  const stats = useMemo(
    () =>
      series.map((s, i) => {
        if (s.dash) return null;
        const col = y[i];
        if (!col) return null;
        let sum = 0;
        let count = 0;
        let peak = -Infinity;
        for (let j = 0; j < col.length; j++) {
          const v = col[j];
          if (typeof v === "number" && Number.isFinite(v)) {
            sum += v;
            count++;
            if (v > peak) peak = v;
          }
        }
        return count > 0 ? { avg: sum / count, peak } : null;
      }),
    [series, y],
  );

  const lastIdx = x.length - 1;
  // Idle: where a dashed projection starts (the newest measured point), else the end.
  const latestIdx = useMemo(() => {
    const dashed = series.flatMap((s, i) => (s.dash ? [i] : []));
    if (!dashed.length) return lastIdx;
    const start = x.findIndex((_, j) => dashed.some((i) => { const v = y[i]?.[j]; return typeof v === "number" && Number.isFinite(v); }));
    return start >= 0 ? start : lastIdx;
  }, [series, x, y, lastIdx]);
  const at = idx !== null && idx >= 0 && idx <= lastIdx ? idx : latestIdx;
  const ts = x[at];

  const measuredCount = series.filter((s) => !s.dash).length;
  const primaryIdx = stats.findIndex(Boolean);
  const primaryStat = primaryIdx >= 0 ? stats[primaryIdx] : null;
  const primarySeries = primaryIdx >= 0 ? series[primaryIdx] : undefined;

  const seriesItems = series.map((s, i) => {
    const v = y[i]?.[at];
    return (
      <span key={s.label} className="flex items-center gap-1.5">
        {s.dash ? (
          <span aria-hidden className="w-3 border-t-2 border-dashed" style={{ borderColor: `var(--chart-${s.color ?? ((i % 4) + 1)})` }} />
        ) : (
          <span
            aria-hidden
            className="h-0.5 w-3 rounded-full"
            style={{ background: `var(--chart-${s.color ?? ((i % 4) + 1)})` }}
          />
        )}
        <span className="text-fg-2">{s.label}</span>
        <span className="num font-medium text-fg">
          {typeof v === "number" && Number.isFinite(v) ? format(v) : DASH}
        </span>
      </span>
    );
  });

  return (
    <figure aria-label={label} className="m-0">
      {showSummary ? (
        <figcaption className="mb-1.5 flex flex-col gap-0.5 text-xs">
          <div className="flex min-h-5 flex-wrap items-center gap-x-3.5 gap-y-0.5">{seriesItems}</div>
          <div className="flex min-h-4 items-center gap-x-2 text-2xs">
            {idx === null ? (
              <>
                {primaryStat && (
                  <span className="num truncate text-fg-3">
                    {measuredCount > 1 && primarySeries ? `${primarySeries.label} ` : ""}
                    avg {format(primaryStat.avg)} · peak {format(primaryStat.peak)}
                  </span>
                )}
                <span className="num ml-auto shrink-0 text-fg-3">{ts === undefined ? "" : "latest"}</span>
              </>
            ) : (
              <span className="num ml-auto shrink-0 font-medium text-fg-2">
                {ts === undefined ? "" : fullFmt.format(ts * 1000)}
              </span>
            )}
          </div>
        </figcaption>
      ) : (
        <figcaption className="mb-1 flex min-h-6 flex-wrap items-center gap-x-4 gap-y-0.5 text-xs">
          {seriesItems}
          <span className="num ml-auto text-fg-3">
            {ts === undefined ? "" : idx === null ? "latest" : fullFmt.format(ts * 1000)}
          </span>
        </figcaption>
      )}
      <div ref={host} style={{ height }} />
    </figure>
  );
}
