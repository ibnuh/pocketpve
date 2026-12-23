import { ChartLine } from "lucide-react";
import { useMemo } from "react";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatPercent, formatRate } from "../../lib/format.ts";
import { useGuestRrd } from "../../lib/guest-queries.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { Card, EmptyState, ErrorState, Freshness, Segmented, Skeleton, TimeChart } from "../ui/index.ts";
import type { TimeChartSeries } from "../ui/index.ts";
import { downsample, formatPressure, hasField } from "./parse.ts";
import type { GuestTabProps } from "./shared.tsx";

export const TIMEFRAMES: { value: RrdTimeframe; label: string; long: string }[] = [
  { value: "hour", label: "1h", long: "last hour" },
  { value: "day", label: "1d", long: "last day" },
  { value: "week", label: "1w", long: "last week" },
  { value: "month", label: "1mo", long: "last month" },
  { value: "year", label: "1y", long: "last year" },
];

const FIELDS = [
  "cpu",
  "mem",
  "maxmem",
  "memhost",
  "netin",
  "netout",
  "diskread",
  "diskwrite",
  "pressurecpusome",
  "pressurecpufull",
  "pressureiosome",
  "pressureiofull",
  "pressurememorysome",
  "pressurememoryfull",
] as const;

interface ChartDef {
  title: string;
  /** Unit note next to the title. */
  unit: string;
  fields: { key: (typeof FIELDS)[number]; label: string }[];
  format: (v: number) => string;
  yUnit?: "bytes" | "bytes/s";
  yMax?: number;
  height?: number;
  fill?: boolean;
}

const CHARTS: ChartDef[] = [
  { title: "CPU", unit: "of allocated cores", fields: [{ key: "cpu", label: "CPU" }], format: (v) => formatPercent(v, v > 0 && v < 0.01 ? 2 : undefined), fill: true },
  {
    title: "Memory",
    unit: "bytes",
    fields: [
      { key: "mem", label: "Used" },
      { key: "maxmem", label: "Max" },
      { key: "memhost", label: "On host" },
    ],
    format: (v) => formatBytes(v),
    yUnit: "bytes",
  },
  {
    title: "Network",
    unit: "per second",
    fields: [
      { key: "netin", label: "In" },
      { key: "netout", label: "Out" },
    ],
    format: formatRate,
    yUnit: "bytes/s",
  },
  {
    title: "Disk IO",
    unit: "per second",
    fields: [
      { key: "diskread", label: "Read" },
      { key: "diskwrite", label: "Write" },
    ],
    format: formatRate,
    yUnit: "bytes/s",
  },
  {
    title: "CPU pressure",
    unit: "% of time stalled",
    fields: [
      { key: "pressurecpusome", label: "Some" },
      { key: "pressurecpufull", label: "Full" },
    ],
    format: formatPressure,
    height: 120,
  },
  {
    title: "IO pressure",
    unit: "% of time stalled",
    fields: [
      { key: "pressureiosome", label: "Some" },
      { key: "pressureiofull", label: "Full" },
    ],
    format: formatPressure,
    height: 120,
  },
  {
    title: "Memory pressure",
    unit: "% of time stalled",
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
  const long = TIMEFRAMES.find((t) => t.value === timeframe)?.long ?? "";
  const syncKey = `guest-metrics-${gref.type}-${gref.vmid}`;

  const charts = useMemo(() => {
    if (!rows) return [];
    // A stopped guest still reports its limits (maxmem, maxcpu): that is not a metric.
    if (!hasField(rows, "cpu") && !hasField(rows, "mem")) return [];
    // Rows may omit fields (guest stopped, RRD gap): nulls pass through as gaps.
    const s = downsample(rows, FIELDS, 300);
    return CHARTS.flatMap((def) => {
      const present = def.fields.filter((f) => hasField(rows, f.key));
      if (present.length === 0) return [];
      const series: TimeChartSeries[] = present.map((f, i) => ({
        label: f.label,
        color: ((i % 4) + 1) as 1 | 2 | 3 | 4,
        ...(def.fill && present.length === 1 ? { fill: true } : {}),
      }));
      return [{ def, x: s.x, y: present.map((f) => s.y[f.key] ?? []), series }];
    });
  }, [rows]);

  return (
    <>
      <div className="mb-4">
        <Segmented
          label="Timeframe"
          className="flex w-full desk:max-w-md"
          items={TIMEFRAMES.map((t) => ({ value: t.value, label: t.label }))}
          value={timeframe}
          onChange={onTimeframe}
        />
        <div className="mt-1.5 flex justify-between px-1 text-xs text-fg-3">
          <span>Averages over the {long}</span>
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
          {charts.map(({ def, x, y, series }) => (
            <Card key={def.title} pad="sm" className="pb-2">
              <div className="mb-1.5 flex items-baseline justify-between gap-3 px-1">
                <h2 className="text-sm font-semibold text-fg">{def.title}</h2>
                <span className="text-xs text-fg-3">{def.unit}</span>
              </div>
              <TimeChart
                syncKey={syncKey}
                label={`${def.title}, ${long}`}
                x={x}
                y={y}
                series={series}
                format={def.format}
                height={def.height ?? 160}
                {...(def.yMax !== undefined ? { yMax: def.yMax } : {})}
                {...(def.yUnit ? { yUnit: def.yUnit } : {})}
              />
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
