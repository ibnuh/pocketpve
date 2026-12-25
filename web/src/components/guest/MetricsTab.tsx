import { ChartLine } from "lucide-react";
import { useMemo } from "react";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatPercent, formatRate } from "../../lib/format.ts";
import { useGuestRrd, useGuestRrdMax } from "../../lib/guest-queries.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { Card, EmptyState, ErrorState, Freshness, Segmented, Skeleton, TimeChart } from "../ui/index.ts";
import type { TimeChartSeries } from "../ui/index.ts";
import { column, downsample, hasMetric } from "../../lib/node-queries.ts";
import { seriesStats } from "../../lib/rrd-stats.ts";
import { CAPTION, TIMEFRAMES } from "../node/timeframes.ts";
import { TransferTotal } from "../node/TransferTotal.tsx";
import { formatPressure } from "./parse.ts";
import type { GuestTabProps } from "./shared.tsx";

interface ChartDef {
  title: string;
  /** Said next to the title when the values alone do not. */
  note?: string;
  fields: { key: string; label: string; limit?: boolean }[];
  format: (v: number) => string;
  yUnit?: "bytes" | "bytes/s";
  height?: number;
  fill?: boolean;
  /** Both fields are rates: say what they add up to, in these words. */
  total?: { keys: [string, string]; words: [string, string] };
}

const CHARTS: ChartDef[] = [
  { title: "CPU", note: "of allocated cores", fields: [{ key: "cpu", label: "CPU" }], format: (v) => formatPercent(v, v > 0 && v < 0.01 ? 2 : undefined), fill: true },
  {
    title: "Memory",
    fields: [
      { key: "mem", label: "Used" },
      { key: "maxmem", label: "Max", limit: true },
      { key: "memhost", label: "On host" },
    ],
    format: (v) => formatBytes(v),
    yUnit: "bytes",
  },
  {
    title: "Network",
    total: { keys: ["netin", "netout"], words: ["in", "out"] },
    fields: [
      { key: "netin", label: "In" },
      { key: "netout", label: "Out" },
    ],
    format: formatRate,
    yUnit: "bytes/s",
  },
  {
    title: "Disk IO",
    total: { keys: ["diskread", "diskwrite"], words: ["read", "written"] },
    fields: [
      { key: "diskread", label: "Read" },
      { key: "diskwrite", label: "Write" },
    ],
    format: formatRate,
    yUnit: "bytes/s",
  },
  {
    title: "CPU pressure",
    fields: [
      { key: "pressurecpusome", label: "Some" },
      { key: "pressurecpufull", label: "Full" },
    ],
    format: formatPressure,
    height: 120,
  },
  {
    title: "IO pressure",
    fields: [
      { key: "pressureiosome", label: "Some" },
      { key: "pressureiofull", label: "Full" },
    ],
    format: formatPressure,
    height: 120,
  },
  {
    title: "Memory pressure",
    fields: [
      { key: "pressurememorysome", label: "Some" },
      { key: "pressurememoryfull", label: "Full" },
    ],
    format: formatPressure,
    height: 120,
  },
];

export function MetricsTab({ gref, timeframe, onTimeframe }: GuestTabProps & { timeframe: RrdTimeframe; onTimeframe: (t: RrdTimeframe) => void }) {
  const q = useGuestRrd(gref, timeframe);
  const rows = q.data;
  const max = useGuestRrdMax(gref, timeframe);
  // Not while the rows on screen are still the previous timeframe's.
  const maxRows = q.isPlaceholderData ? undefined : max.data;
  const long = TIMEFRAMES.find((t) => t.value === timeframe)?.long ?? "";
  const syncKey = `guest-metrics-${gref.type}-${gref.vmid}`;

  const charts = useMemo(() => {
    if (!rows) return [];
    // A stopped guest still reports its limits (maxmem, maxcpu): that is not a metric.
    if (!hasMetric(rows, "cpu") && !hasMetric(rows, "mem")) return [];
    // Rows may omit fields (guest stopped, RRD gap): nulls pass through as gaps.
    const points = downsample(rows, 300);
    const x = points.map((r) => r.time);
    return CHARTS.flatMap((def) => {
      const present = def.fields.filter((f) => hasMetric(rows, f.key));
      if (present.length === 0) return [];
      const series: TimeChartSeries[] = present.map((f, i) => ({
        label: f.label,
        color: ((i % 4) + 1) as 1 | 2 | 3 | 4,
        ...(def.fill && present.length === 1 ? { fill: true } : {}),
        ...(f.limit ? { limit: true } : {}),
      }));
      const keys = present.map((f) => f.key);
      return [{ def, keys, x, y: keys.map((k) => column(points, k)), series }];
    });
  }, [rows]);

  // Apart from `charts`: the MAX rows arriving must not re-plot anything.
  const stats = useMemo(
    () => charts.map(({ keys }) => seriesStats(rows ?? [], keys, maxRows)),
    [charts, rows, maxRows],
  );

  return (
    <>
      <div className="mb-4">
        <Segmented
          label="Timeframe"
          className="flex w-full desk:max-w-md"
          items={TIMEFRAMES}
          value={timeframe}
          onChange={onTimeframe}
        />
        <div className="mt-1.5 flex justify-between px-1 text-xs text-fg-3">
          <span>{CAPTION}</span>
          <Freshness updatedAt={q.dataUpdatedAt} stale={q.isError} />
        </div>
      </div>
      {!rows ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <div className="space-y-3 desk:grid desk:grid-cols-2 desk:gap-4 desk:space-y-0">
            <Skeleton className="h-[250px] w-full rounded-card" />
            <Skeleton className="h-[250px] w-full rounded-card" />
          </div>
        )
      ) : charts.length === 0 ? (
        <EmptyState
          icon={<ChartLine size={22} aria-hidden />}
          title="No metrics in this period"
          description={`Nothing was recorded over the ${long}: the guest was probably not running. Try a longer period.`}
        />
      ) : (
        <div className={cx("space-y-3 transition-opacity desk:grid desk:grid-cols-2 desk:gap-4 desk:space-y-0", q.isPlaceholderData && "opacity-60")}>
          {charts.map(({ def, x, y, series }, i) => (
            <Card key={def.title} pad="sm" className="pb-2">
              <TimeChart
                title={def.title}
                note={def.note}
                syncKey={syncKey}
                label={`${def.title}, ${long}`}
                x={x}
                y={y}
                series={series}
                peaks={stats[i]?.peaks}
                averages={stats[i]?.averages}
                format={def.format}
                height={def.height ?? 160}
                {...(def.yUnit ? { yUnit: def.yUnit } : {})}
              />
              {def.total && <TransferTotal rows={q.isPlaceholderData ? undefined : rows} timeframe={timeframe} {...def.total} />}
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
