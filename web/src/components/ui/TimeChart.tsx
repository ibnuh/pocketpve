import { Suspense, lazy } from "react";
import type { ComponentType } from "react";
import { Skeleton } from "./Skeleton.tsx";

export interface TimeChartSeries {
  label: string;
  /** Series colour slot. Assign in fixed order (1, 2, 3, 4); never more than four. */
  color?: 1 | 2 | 3 | 4;
  /** Soft area fill under the line (use for a single series). */
  fill?: boolean;
  /** Dashed line, for a projection beyond the measured data (null over the measured part,
   *  its first value at the newest measured point). The idle legend shows that point. */
  dash?: boolean;
  /** A constant limit (a total, a maximum): a thin neutral dashed line, left out of the
   *  average and peak. */
  limit?: boolean;
}

export interface TimeChartProps {
  /** Epoch SECONDS, ascending. */
  x: number[];
  /** One array per series, aligned with `x`. null = gap. */
  y: (number | null | undefined)[][];
  series: TimeChartSeries[];
  /** Formats axis ticks and legend values, e.g. (v) => formatPercent(v). */
  format: (value: number) => string;
  /** The values are bytes or bytes per second: y ticks fall on powers of two
   *  (512 MiB, 1 GiB, 2 GiB …) and are labelled without trailing zeros. */
  yUnit?: "bytes" | "bytes/s";
  /** Fixed y range. Default: 0 .. auto. One axis only: never mix units in one chart. */
  yMin?: number;
  height?: number;
  /** Accessible summary, e.g. "CPU usage, last hour". */
  label: string;
  /** Shared key to synchronize crosshairs across multiple charts. */
  syncKey?: string;
  /** Show compact avg/peak summary stats when idle (default true). */
  showSummary?: boolean;
  /** Heading shown in the chart's own header, with the average and peak beside it. */
  title?: string;
  titleAs?: "h2" | "h3";
  /** What the title leaves out, e.g. "1 min". */
  note?: string | undefined;
  /** True peaks per series, where the plotted rows are averages that hide them. */
  peaks?: (number | null)[] | undefined;
  /** Averages per series, where the plotted points are not the samples themselves. */
  averages?: (number | null)[] | undefined;
}

let Loaded: ComponentType<TimeChartProps> | null = null;
const load = () =>
  import("./TimeChartImpl.tsx").then((m) => {
    Loaded = m.default;
    return m;
  });
const Impl = lazy(load);

/** Fetches the chart code ahead of time (the app calls this when idle). Once it is in, charts
 *  render directly: a Suspense boundary would still suspend once and React reveals suspended
 *  content in ~300 ms batches, which made every chart screen wait. */
export const preloadTimeChart = (): Promise<unknown> => load().catch(() => undefined);

/** Time-series line chart (uPlot, loaded on demand). Responsive, theme-aware, with a
 *  touch crosshair; the legend above the plot shows the values under the finger, or the
 *  latest sample and summary stats when idle. */
export function TimeChart(props: TimeChartProps) {
  const showSummary = props.showSummary ?? true;
  const h = (props.height ?? 180) + (props.title || showSummary ? 48 : 28);
  return (
    <div style={{ minHeight: h }}>
      {Loaded ? (
        <Loaded {...props} />
      ) : (
        <Suspense fallback={<Skeleton className="w-full rounded-control" style={{ height: h }} />}>
          <Impl {...props} />
        </Suspense>
      )}
    </div>
  );
}
