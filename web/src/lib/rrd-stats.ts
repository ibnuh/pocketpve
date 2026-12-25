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

/** The length of each timeframe. A month is the last 30 days, not a calendar month. */
export const PERIOD_S: Record<RrdTimeframe, number> = { hour: 3600, day: 86_400, week: 7 * 86_400, month: 30 * 86_400, year: 365 * 86_400 };

export interface Transferred {
  bytes: number;
  /** A noticeable part of the period has no sample: the real total may be higher. */
  partial: boolean;
}

/** Bytes moved in the period that ends at the newest row, from a rate column (bytes per second)
 *  of the raw AVERAGE rows: each row's rate over one time step. A row without the value adds
 *  nothing. Null where that cannot be told: under two rows, or no value at all. */
export function transferred(rows: RrdRow[], key: string, periodS: number): Transferred | null {
  const byTime = new Map<number, RrdRow>();
  for (const r of rows) if (Number.isFinite(r.time)) byTime.set(r.time, r);
  const times = [...byTime.keys()].sort((a, b) => a - b);
  // The step is the commonest distance between rows, so that a missing row does not stretch it.
  const gaps = new Map<number, number>();
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    gaps.set(gap, (gaps.get(gap) ?? 0) + 1);
  }
  const step = [...gaps].sort(([a, n], [b, m]) => m - n || a - b)[0]?.[0];
  if (step === undefined) return null;
  const start = times[times.length - 1]! - periodS;
  let bytes = 0;
  let covered = 0;
  for (const t of times) {
    const v = byTime.get(t)![key];
    // Rows can reach further back than the period: only the part inside it counts.
    const seconds = Math.min(step, t - start);
    if (typeof v !== "number" || !Number.isFinite(v) || seconds <= 0) continue;
    bytes += v * seconds;
    covered += seconds;
  }
  return covered ? { bytes, partial: covered < 0.95 * periodS } : null;
}
