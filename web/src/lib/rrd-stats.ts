/** The figures beside a chart, from RRD rows as Proxmox sent them: the plotted points are
 *  averages of averages, which lose the peaks. */
import type { RrdRow } from "./node-queries.ts";
import type { RrdTimeframe } from "./queries.ts";

/** Where one row averages so long a time that the peaks need a `cf=MAX` read of their own.
 *  Over an hour or a day the rows are a minute each and the two read the same. */
export const needsMaxRows = (timeframe: RrdTimeframe): boolean => timeframe === "week" || timeframe === "month" || timeframe === "year";

export interface SeriesStats {
  /** One per key: the mean and the largest value, null where no row has one. */
  averages: (number | null)[];
  peaks: (number | null)[];
}

/** `rows` are the raw AVERAGE rows. `maxRows` (cf=MAX) can only raise a peak; those older than
 *  the first of `rows` are left out, as a cached answer may reach further back. */
export function seriesStats(rows: RrdRow[], keys: string[], maxRows: RrdRow[] = []): SeriesStats {
  let from = Infinity;
  for (const r of rows) if (r.time < from) from = r.time;
  const inPeriod = maxRows.filter((r) => r.time >= from);
  const out: SeriesStats = { averages: [], peaks: [] };
  for (const key of keys) {
    let sum = 0;
    let count = 0;
    let peak: number | null = null;
    for (const r of rows) {
      const v = r[key];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      sum += v;
      count++;
      if (peak === null || v > peak) peak = v;
    }
    for (const r of inPeriod) {
      const v = r[key];
      if (typeof v === "number" && Number.isFinite(v) && peak !== null && v > peak) peak = v;
    }
    out.averages.push(count ? sum / count : null);
    out.peaks.push(peak);
  }
  return out;
}
