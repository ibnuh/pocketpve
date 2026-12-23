import { useMemo } from "react";
import type { ReactNode } from "react";
import { formatBytes, formatPercent, formatRate } from "../../lib/format.ts";
import { column, downsample, hasMetric, useNodeRrdFull } from "../../lib/node-queries.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { Card, ErrorState, Freshness, Section, Segmented, Skeleton, TimeChart } from "../ui/index.ts";
import type { TimeChartSeries } from "../ui/index.ts";
import { TempCharts } from "./TempCharts.tsx";
import { TF_VALUES, TIMEFRAMES } from "./timeframes.ts";
import { useUrlParam } from "./url.ts";

const HEIGHT = 150;
const MiB = 1024 ** 2;

// Series definitions live outside the component: a stable identity keeps uPlot from
// rebuilding. Colour follows the entity ("Total" is always slot 4).
const S = {
  cpu: [
    { label: "CPU", color: 1, fill: true },
    { label: "IO wait", color: 2 },
  ],
  load: [{ label: "Load average", color: 1, fill: true }],
  mem: [
    { label: "Used", color: 1, fill: true },
    { label: "Available", color: 3 },
    { label: "Total", color: 4 },
  ],
  memArc: [
    { label: "Used", color: 1, fill: true },
    { label: "ZFS ARC", color: 2 },
    { label: "Available", color: 3 },
    { label: "Total", color: 4 },
  ],
  usedTotal: [
    { label: "Used", color: 1, fill: true },
    { label: "Total", color: 4 },
  ],
  net: [
    { label: "In", color: 1 },
    { label: "Out", color: 2 },
  ],
  some: [{ label: "Some", color: 1, fill: true }],
  someFull: [
    { label: "Some", color: 1, fill: true },
    { label: "Full", color: 2 },
  ],
} satisfies Record<string, TimeChartSeries[]>;

// Tiny values need more digits, or neighbouring axis ticks print the same label.
const pct = (v: number) => formatPercent(v, v > 0 && v < 0.01 ? 2 : v < 0.1 ? 1 : 0);
const load = (v: number) => v.toFixed(v < 10 ? 2 : 1);
/** PSI values already are percentages (0..100) of time stalled. */
const psi = (v: number) => `${v.toFixed(v < 10 ? 2 : 1)}%`;
const bytes = (v: number) => formatBytes(v);

function Chart({ title, unit, note, children }: { title: string; unit?: string; note?: ReactNode; children: ReactNode }) {
  return (
    <Card pad="sm" className="pb-2">
      <div className="mb-1.5 flex items-baseline justify-between gap-3 px-1">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {unit && <span className="text-xs text-fg-3">{unit}</span>}
      </div>
      {children}
      {note && <p className="mt-2 px-1 text-xs leading-snug text-fg-3">{note}</p>}
    </Card>
  );
}

export function MetricsTab({ node }: { node: string }) {
  const [tf, setTf] = useUrlParam<RrdTimeframe>("tf", "hour", TF_VALUES);
  const rrd = useNodeRrdFull(node, tf);
  const long = TIMEFRAMES.find((t) => t.value === tf)?.long ?? tf;
  const syncKey = `node-metrics-${node}`;

  // Everything the charts need, built once per response: TimeChart re-plots whenever
  // the identity of `x`/`y` changes.
  const d = useMemo(() => {
    const rows = downsample(rrd.data ?? [], 300);
    const arc = hasMetric(rows, "arcsize", 16 * MiB);
    const mem = [column(rows, "memused")];
    if (arc) mem.push(column(rows, "arcsize"));
    mem.push(column(rows, "memavailable"), column(rows, "memtotal"));
    return {
      n: rows.length,
      x: rows.map((r) => r.time),
      cpu: [column(rows, "cpu"), column(rows, "iowait")],
      load: [column(rows, "loadavg")],
      arc,
      mem,
      hasAvail: hasMetric(rows, "memavailable"),
      swap: hasMetric(rows, "swaptotal", 0) ? [column(rows, "swapused"), column(rows, "swaptotal")] : undefined,
      net: [column(rows, "netin"), column(rows, "netout")],
      root: [column(rows, "rootused"), column(rows, "roottotal")],
      psiCpu: hasMetric(rows, "pressurecpusome") ? [column(rows, "pressurecpusome")] : undefined,
      psiIo: hasMetric(rows, "pressureiosome") ? [column(rows, "pressureiosome"), column(rows, "pressureiofull")] : undefined,
      psiMem: hasMetric(rows, "pressurememorysome")
        ? [column(rows, "pressurememorysome"), column(rows, "pressurememoryfull")]
        : undefined,
    };
  }, [rrd.data]);

  const picker = (
    <div className="mb-4">
      <Segmented label="Timeframe" items={TIMEFRAMES} value={tf} onChange={setTf} className="flex w-full desk:max-w-md" />
      <div className="mt-1.5 flex justify-between px-1 text-xs text-fg-3">
        <span>Averages over the {long}</span>
        <Freshness updatedAt={rrd.dataUpdatedAt} stale={rrd.isError} />
      </div>
    </div>
  );

  if (!rrd.data) {
    return (
      <>
        {picker}
        {rrd.isError ? (
          <ErrorState error={rrd.error} onRetry={() => void rrd.refetch()} retrying={rrd.isFetching} />
        ) : (
          <div className="space-y-3 wide:grid wide:grid-cols-2 wide:gap-4 wide:space-y-0">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-[236px] rounded-card" />
            ))}
          </div>
        )}
      </>
    );
  }
  if (d.n < 2) {
    return (
      <>
        {picker}
        <p className="py-10 text-center text-13 text-fg-2">No samples for the {long} yet.</p>
      </>
    );
  }

  const psiAny = d.psiCpu ?? d.psiIo ?? d.psiMem;
  return (
    <div className={rrd.isPlaceholderData ? "opacity-60 transition-opacity" : "transition-opacity"}>
      {picker}
      <div className="mb-5 space-y-3 wide:grid wide:grid-cols-2 wide:gap-4 wide:space-y-0">
        <Chart title="CPU" unit="utilisation & IO wait">
          <TimeChart syncKey={syncKey} label={`CPU usage and IO wait, ${long}`} x={d.x} y={d.cpu} series={S.cpu} format={pct} height={HEIGHT} />
        </Chart>
        <Chart title="Load average" unit="1 min">
          <TimeChart syncKey={syncKey} label={`Load average, ${long}`} x={d.x} y={d.load} series={S.load} format={load} height={HEIGHT} />
        </Chart>
        <Chart title="Memory" unit="bytes" note={d.hasAvail ? "Available = what could be handed to new work without swapping (free + reclaimable cache)." : undefined}>
          <TimeChart syncKey={syncKey} label={`Memory used, available and total, ${long}`} x={d.x} y={d.mem} series={d.arc ? S.memArc : S.mem} format={bytes} yUnit="bytes" height={HEIGHT} />
        </Chart>
        {d.swap && (
          <Chart title="Swap" unit="bytes">
            <TimeChart syncKey={syncKey} label={`Swap used and total, ${long}`} x={d.x} y={d.swap} series={S.usedTotal} format={bytes} yUnit="bytes" height={HEIGHT} />
          </Chart>
        )}
        <Chart title="Network" unit="per second">
          <TimeChart syncKey={syncKey} label={`Network traffic in and out, ${long}`} x={d.x} y={d.net} series={S.net} format={formatRate} yUnit="bytes/s" height={HEIGHT} />
        </Chart>
        <Chart title="Root filesystem" unit="bytes">
          <TimeChart syncKey={syncKey} label={`Root filesystem used and total, ${long}`} x={d.x} y={d.root} series={S.usedTotal} format={bytes} yUnit="bytes" height={HEIGHT} />
        </Chart>
      </div>
      <TempCharts node={node} tf={tf} long={long} />
      {psiAny && (
        <Section title="Pressure stall (PSI)">
          <p className="-mt-1 mb-2.5 px-1 text-xs leading-snug text-fg-3">
            Share of time tasks waited for a resource. "Some": at least one task stalled. "Full": all of them at once.
          </p>
          <div className="space-y-3 wide:grid wide:grid-cols-3 wide:gap-4 wide:space-y-0">
            {d.psiCpu && (
              <Card pad="sm" className="pb-2">
                <div className="mb-1.5 flex items-baseline justify-between gap-3 px-1">
                  <h3 className="text-sm font-semibold text-fg">CPU</h3>
                  <span className="text-xs text-fg-3">% stalled</span>
                </div>
                <TimeChart syncKey={syncKey} label={`CPU pressure, ${long}`} x={d.x} y={d.psiCpu} series={S.some} format={psi} height={110} />
              </Card>
            )}
            {d.psiIo && (
              <Card pad="sm" className="pb-2">
                <div className="mb-1.5 flex items-baseline justify-between gap-3 px-1">
                  <h3 className="text-sm font-semibold text-fg">IO</h3>
                  <span className="text-xs text-fg-3">% stalled</span>
                </div>
                <TimeChart syncKey={syncKey} label={`IO pressure, ${long}`} x={d.x} y={d.psiIo} series={S.someFull} format={psi} height={110} />
              </Card>
            )}
            {d.psiMem && (
              <Card pad="sm" className="pb-2">
                <div className="mb-1.5 flex items-baseline justify-between gap-3 px-1">
                  <h3 className="text-sm font-semibold text-fg">Memory</h3>
                  <span className="text-xs text-fg-3">% stalled</span>
                </div>
                <TimeChart syncKey={syncKey} label={`Memory pressure, ${long}`} x={d.x} y={d.psiMem} series={S.someFull} format={psi} height={110} />
              </Card>
            )}
          </div>
        </Section>
      )}
    </div>
  );
}
