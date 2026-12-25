import { useMemo } from "react";
import type { ReactNode } from "react";
import { formatBytes, formatPercent, formatRate } from "../../lib/format.ts";
import { column, downsample, hasMetric, useNodeRrdFull } from "../../lib/node-queries.ts";
import type { RrdRow } from "../../lib/node-queries.ts";
import { useNodeRrdMax } from "../../lib/queries.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { seriesStats } from "../../lib/rrd-stats.ts";
import { Card, ErrorState, Freshness, Section, Segmented, Skeleton, TimeChart } from "../ui/index.ts";
import type { TimeChartSeries } from "../ui/index.ts";
import { TempCharts } from "./TempCharts.tsx";
import { CAPTION, TF_VALUES, TIMEFRAMES } from "./timeframes.ts";
import { TransferTotal } from "./TransferTotal.tsx";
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
  load: [{ label: "1 min", color: 1, fill: true }],
  mem: [
    { label: "Used", color: 1, fill: true },
    { label: "Available", color: 3 },
    { label: "Total", color: 4, limit: true },
  ],
  memArc: [
    { label: "Used", color: 1, fill: true },
    { label: "ZFS ARC", color: 2 },
    { label: "Available", color: 3 },
    { label: "Total", color: 4, limit: true },
  ],
  usedTotal: [
    { label: "Used", color: 1, fill: true },
    { label: "Total", color: 4, limit: true },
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

function Chart({ note, children }: { note?: ReactNode; children: ReactNode }) {
  return (
    <Card pad="sm" className="pb-2">
      {children}
      {note && <p className="mt-2 px-1 text-xs leading-snug text-fg-3">{note}</p>}
    </Card>
  );
}

export function MetricsTab({ node }: { node: string }) {
  const [tf, setTf] = useUrlParam<RrdTimeframe>("tf", "hour", TF_VALUES);
  const rrd = useNodeRrdFull(node, tf);
  const max = useNodeRrdMax(node, tf);
  // Not while the rows on screen are still the previous timeframe's.
  const maxRows = rrd.isPlaceholderData ? undefined : (max.data as unknown as RrdRow[] | undefined);
  const long = TIMEFRAMES.find((t) => t.value === tf)?.long ?? tf;
  const syncKey = `node-metrics-${node}`;

  // Everything the charts need, built once per response: TimeChart re-plots whenever
  // the identity of `x`/`y` changes.
  const d = useMemo(() => {
    const rows = downsample(rrd.data ?? [], 300);
    const arc = hasMetric(rows, "arcsize", 16 * MiB);
    const keys = {
      cpu: ["cpu", "iowait"],
      load: ["loadavg"],
      mem: ["memused", ...(arc ? ["arcsize"] : []), "memavailable", "memtotal"],
      swap: ["swapused", "swaptotal"],
      net: ["netin", "netout"],
      root: ["rootused", "roottotal"],
      psiCpu: ["pressurecpusome"],
      psiIo: ["pressureiosome", "pressureiofull"],
      psiMem: ["pressurememorysome", "pressurememoryfull"],
    };
    const cols = (k: string[]) => k.map((key) => column(rows, key));
    return {
      n: rows.length,
      x: rows.map((r) => r.time),
      keys,
      cpu: cols(keys.cpu),
      load: cols(keys.load),
      arc,
      mem: cols(keys.mem),
      hasAvail: hasMetric(rows, "memavailable"),
      swap: hasMetric(rows, "swaptotal", 0) ? cols(keys.swap) : undefined,
      net: cols(keys.net),
      root: cols(keys.root),
      psiCpu: hasMetric(rows, "pressurecpusome") ? cols(keys.psiCpu) : undefined,
      psiIo: hasMetric(rows, "pressureiosome") ? cols(keys.psiIo) : undefined,
      psiMem: hasMetric(rows, "pressurememorysome") ? cols(keys.psiMem) : undefined,
    };
  }, [rrd.data]);

  // Apart from `d`: the MAX rows arriving must not re-plot anything.
  const stats = useMemo(() => {
    const of = (keys: string[]) => seriesStats(rrd.data ?? [], keys, maxRows);
    const k = d.keys;
    return {
      cpu: of(k.cpu),
      load: of(k.load),
      mem: of(k.mem),
      swap: of(k.swap),
      net: of(k.net),
      root: of(k.root),
      psiCpu: of(k.psiCpu),
      psiIo: of(k.psiIo),
      psiMem: of(k.psiMem),
    };
  }, [d, rrd.data, maxRows]);

  const picker = (
    <div className="mb-4">
      <Segmented label="Timeframe" items={TIMEFRAMES} value={tf} onChange={setTf} className="flex w-full desk:max-w-md" />
      <div className="mt-1.5 flex justify-between px-1 text-xs text-fg-3">
        <span>{CAPTION}</span>
        <Freshness updatedAt={rrd.dataUpdatedAt} stale={rrd.isError} />
      </div>
    </div>
  );

  // The same wrapper in every state: the timeframe control stays the same element (and keeps
  // the focus) when the charts arrive.
  if (!rrd.data) {
    return (
      <div>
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
      </div>
    );
  }
  if (d.n < 2) {
    return (
      <div>
        {picker}
        <p className="py-10 text-center text-13 text-fg-2">No samples for the {long} yet.</p>
      </div>
    );
  }

  const psiAny = d.psiCpu ?? d.psiIo ?? d.psiMem;
  return (
    <div className={rrd.isPlaceholderData ? "opacity-60 transition-opacity" : "transition-opacity"}>
      {picker}
      <div className="mb-5 space-y-3 wide:grid wide:grid-cols-2 wide:gap-4 wide:space-y-0">
        <Chart>
          <TimeChart title="CPU" syncKey={syncKey} label={`CPU usage and IO wait, ${long}`} x={d.x} y={d.cpu} {...stats.cpu} series={S.cpu} format={pct} height={HEIGHT} />
        </Chart>
        <Chart>
          <TimeChart title="Load average" syncKey={syncKey} label={`Load average, ${long}`} x={d.x} y={d.load} {...stats.load} series={S.load} format={load} height={HEIGHT} />
        </Chart>
        <Chart note={d.hasAvail ? "Available = what could be handed to new work without swapping (free + reclaimable cache)." : undefined}>
          <TimeChart title="Memory" syncKey={syncKey} label={`Memory used, available and total, ${long}`} x={d.x} y={d.mem} {...stats.mem} series={d.arc ? S.memArc : S.mem} format={bytes} yUnit="bytes" height={HEIGHT} />
        </Chart>
        {d.swap && (
          <Chart>
            <TimeChart title="Swap" syncKey={syncKey} label={`Swap used and total, ${long}`} x={d.x} y={d.swap} {...stats.swap} series={S.usedTotal} format={bytes} yUnit="bytes" height={HEIGHT} />
          </Chart>
        )}
        <Chart>
          <TimeChart title="Network" syncKey={syncKey} label={`Network traffic in and out, ${long}`} x={d.x} y={d.net} {...stats.net} series={S.net} format={formatRate} yUnit="bytes/s" height={HEIGHT} />
          <TransferTotal rows={rrd.isPlaceholderData ? undefined : rrd.data} timeframe={tf} keys={["netin", "netout"]} words={["in", "out"]} />
        </Chart>
        <Chart>
          <TimeChart title="Root filesystem" syncKey={syncKey} label={`Root filesystem used and total, ${long}`} x={d.x} y={d.root} {...stats.root} series={S.usedTotal} format={bytes} yUnit="bytes" height={HEIGHT} />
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
                <TimeChart title="CPU" titleAs="h3" syncKey={syncKey} label={`CPU pressure, ${long}`} x={d.x} y={d.psiCpu} {...stats.psiCpu} series={S.some} format={psi} height={110} />
              </Card>
            )}
            {d.psiIo && (
              <Card pad="sm" className="pb-2">
                <TimeChart title="IO" titleAs="h3" syncKey={syncKey} label={`IO pressure, ${long}`} x={d.x} y={d.psiIo} {...stats.psiIo} series={S.someFull} format={psi} height={110} />
              </Card>
            )}
            {d.psiMem && (
              <Card pad="sm" className="pb-2">
                <TimeChart title="Memory" titleAs="h3" syncKey={syncKey} label={`Memory pressure, ${long}`} x={d.x} y={d.psiMem} {...stats.psiMem} series={S.someFull} format={psi} height={110} />
              </Card>
            )}
          </div>
        </Section>
      )}
    </div>
  );
}
