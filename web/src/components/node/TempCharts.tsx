import { useMemo } from "react";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { column, downsample } from "../../lib/node-queries.ts";
import type { TempSeries } from "../../lib/pve-types.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { useSession, useTempHistory } from "../../lib/queries.ts";
import { Card, ErrorState, Section, Skeleton, TimeChart } from "../ui/index.ts";
import type { TimeChartSeries } from "../ui/index.ts";

const GROUPS: { group: TempSeries["group"]; title: string }[] = [
  { group: "cpu", title: "CPU" },
  { group: "drive", title: "Drives" },
  { group: "other", title: "Board and devices" },
];

const deg = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}°`;

const dateFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** Temperature history for the Metrics tab. PocketPVE samples it once a minute over SSH
 *  (Proxmox keeps no temperature RRD), so it only exists for the host it reaches by SSH and
 *  only since PocketPVE started recording. */
export function TempCharts({ node, tf, long }: { node: string; tf: RrdTimeframe; long: string }) {
  const me = useSession();
  const local = useLocalNode();
  const isLocal = !local || node === local;
  const enabled = !!me?.features.sensors && isLocal;
  const q = useTempHistory(tf, enabled);

  const d = useMemo(() => {
    const data = q.data;
    if (!data?.available || !data.series.length) return null;
    const rows = downsample(data.rows, 300);
    const x = rows.map((r) => r.time);
    const groups = GROUPS.map(({ group, title }) => {
      const series = data.series.filter((s) => s.group === group).slice(0, 4);
      const peaks = series.map((s) => {
        let peak: number | null = null;
        for (const r of data.rows) {
          const v = r[`${s.key}:max`];
          if (typeof v === "number" && (peak === null || v > peak)) peak = v;
        }
        return peak;
      });
      // Start the axis just below the coolest reading: from 0 °C every line looks flat.
      let lo = Infinity;
      for (const col of series.map((s) => column(rows, s.key))) for (const v of col) if (v !== null && v < lo) lo = v;
      const yMin = Number.isFinite(lo) ? Math.max(0, Math.floor((lo - 5) / 10) * 10) : 0;
      return {
        title,
        yMin,
        series: series.map((s, i): TimeChartSeries => ({ label: s.label, color: (i + 1) as 1 | 2 | 3 | 4, fill: series.length === 1 })),
        y: series.map((s) => column(rows, s.key)),
        peaks,
      };
    }).filter((g) => g.series.length);
    return { n: rows.filter((r) => Object.keys(r).length > 1).length, x, groups, since: data.since };
  }, [q.data]);

  if (!enabled || q.data?.available === false) return null;
  if (!q.data && q.isError) {
    return (
      <Section title="Temperatures">
        <Card>
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} title="Could not load temperatures" />
        </Card>
      </Section>
    );
  }
  if (!q.data) {
    return (
      <Section title="Temperatures">
        <Skeleton className="h-[230px] rounded-card" />
      </Section>
    );
  }

  const since = d?.since ? dateFmt.format(new Date(d.since * 1000)) : null;
  const note = since ? `Sampled by PocketPVE every minute since ${since}; Proxmox keeps no temperature history.` : null;

  if (!d || d.n < 2) {
    return (
      <Section title="Temperatures">
        <Card>
          <p className="py-4 text-center text-13 text-fg-2">
            {since ? `Not enough samples for the ${long} yet.` : "Recording temperatures. The first points appear within a few minutes."}
          </p>
          <p className="text-xs leading-snug text-fg-3">
            {note ?? "Proxmox keeps no temperature history, so PocketPVE samples the sensors once a minute and keeps a year of it."}
          </p>
        </Card>
      </Section>
    );
  }

  return (
    <Section title="Temperatures">
      <div className="space-y-3 wide:grid wide:grid-cols-2 wide:gap-5 wide:space-y-0">
        {d.groups.map((g) => (
          <Card key={g.title}>
            {/* One sensor: its peak fits the header. Several: one line lists them all. */}
            <TimeChart
              title={g.title}
              titleAs="h3"
              showSummary={g.series.length === 1}
              peaks={g.peaks}
              label={`${g.title} temperature, ${long}`}
              x={d.x}
              y={g.y}
              series={g.series}
              format={deg}
              yMin={g.yMin}
              height={130}
            />
            {g.series.length > 1 && (
              <p className="num mt-2 text-xs text-fg-3">
                Peak {g.series.flatMap((s, i) => (g.peaks[i] == null ? [] : [`${s.label} ${deg(g.peaks[i])}`])).join(" · ")}
              </p>
            )}
          </Card>
        ))}
      </div>
      {note && <p className="mt-2 px-1 text-xs leading-snug text-fg-3">{note}</p>}
    </Section>
  );
}
