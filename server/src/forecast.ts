/**
 * Storage fill forecast: a pure function from PVE's storage RRD series
 * (`nodes/<n>/storage/<s>/rrddata?timeframe=month`, fields `time`, `used`, `total`) to a
 * trend and the dates the storage reaches 90 % and 100 %.
 *
 * Method (docs/app-api.md#storage-forecast):
 * 1. Keep the last WINDOW_DAYS of samples that have both `used` and a positive `total`
 *    (RRD gaps are nulls and are skipped, so any sample step works).
 * 2. Bucket them into days counted back from the newest sample and take each day's
 *    median: a temporary file that lives for a few hours does not move the trend.
 * 3. A single day far above both its neighbours is dropped (it came and went). A drop
 *    between two days of more than STEP_DROP_PCT of the size is a one-off cleanup
 *    (a deleted backup or disk), not a trend: the series is split there into segments.
 *    Only drops split it. A jump up is real growth (a new disk on a thin pool).
 * 4. One slope for all segments, each with its own level (pooled within-segment least
 *    squares). One pass drops days whose residual is far out (median absolute deviation)
 *    and fits again. This runs twice: over the whole window weighted so the last week
 *    counts most (half-life HALF_LIFE_DAYS), and over the last RECENT_DAYS alone; the
 *    steeper of the fits whose slope is clearly positive (t >= 2) is used.
 * 5. The projection starts from the newest sample, not from the fitted line, so it joins
 *    the history; "steady" when the slope is not clearly positive (t < 2), negligible or
 *    would take more than MAX_DAYS.
 *
 * LVM thin pools: PVE's lvmthin plugin already reports the pool's data usage (data_percent
 * of the size) as `used`; the RRD has no separate metadata column.
 */

export const DAY = 86_400;
export const WINDOW_DAYS = 30;
/** Less history than this (between the first and last day) is "not enough data". */
export const MIN_SPAN_DAYS = 6;
export const MIN_DAYS = 5;
export const HALF_LIFE_DAYS = 7;
/** The short window fitted next to the whole one. */
export const RECENT_DAYS = 7;
/** A day-to-day drop larger than this share of the size splits the series. */
export const STEP_DROP_PCT = 1;
/** Growth slower than this share of the size per day is "steady". */
export const MIN_RATE_PCT = 0.02;
/** Further out than this is "steady" (no dates). */
export const MAX_DAYS = 3 * 365;

export interface RrdSample {
  time?: unknown;
  used?: unknown;
  total?: unknown;
}

export type Trend = "growing" | "steady" | "unknown";

export interface Forecast {
  /** `unknown`: not enough data; no rate or dates then. */
  trend: Trend;
  /** Fitted growth in bytes per day (may be negative); null when unknown. */
  bytesPerDay: number | null;
  /** The newest sample: epoch seconds, bytes used and size. Null without any usable sample. */
  at: number | null;
  used: number | null;
  total: number | null;
  /** Epoch seconds the storage reaches 90 % / 100 % at this rate (`at` when it already has); null when steady or unknown. */
  full90At: number | null;
  full100At: number | null;
  /** Days from `at` to those dates (0 when already there). */
  daysTo90: number | null;
  daysTo100: number | null;
  /** Days of history the fit used (first to last day). */
  spanDays: number;
}

const finite = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

interface Day {
  t: number;
  y: number;
  seg: number;
  w: number;
}

interface Fit {
  slope: number;
  se: number;
  residuals: number[];
}

/** Weighted least squares with one slope and a level per segment. */
function pooledFit(days: Day[]): Fit | null {
  const segs = new Map<number, { sw: number; st: number; sy: number }>();
  for (const d of days) {
    const s = segs.get(d.seg) ?? { sw: 0, st: 0, sy: 0 };
    s.sw += d.w;
    s.st += d.w * d.t;
    s.sy += d.w * d.y;
    segs.set(d.seg, s);
  }
  let sxx = 0;
  let sxy = 0;
  for (const d of days) {
    const s = segs.get(d.seg)!;
    const dt = d.t - s.st / s.sw;
    sxx += d.w * dt * dt;
    sxy += d.w * dt * (d.y - s.sy / s.sw);
  }
  if (!(sxx > 0)) return null;
  const slope = sxy / sxx;
  const residuals = days.map((d) => {
    const s = segs.get(d.seg)!;
    return d.y - (s.sy / s.sw + slope * (d.t - s.st / s.sw));
  });
  // Standard error with the weights read as frequencies scaled to the effective sample size.
  const sw = days.reduce((a, d) => a + d.w, 0);
  const sw2 = days.reduce((a, d) => a + d.w * d.w, 0);
  const nEff = (sw * sw) / sw2;
  const dof = nEff - segs.size - 1;
  const rss = days.reduce((a, d, i) => a + d.w * residuals[i]! ** 2, 0);
  const se = dof > 0 ? Math.sqrt((rss / sw) * (nEff / dof) / ((sxx / sw) * nEff)) : Infinity;
  return { slope, se, residuals };
}

/** Steps 3 and 4 on the days younger than `maxAge`; null with fewer than MIN_DAYS of them. */
function fitWindow(daily: { t: number; y: number }[], at: number, total: number, maxAge: number, halfLife: number | null): Fit | null {
  const stepBytes = (STEP_DROP_PCT / 100) * total;
  // A single day far above both neighbours that are level with each other (something
  // that came and went) would otherwise read as growth followed by a cleanup.
  const recent = daily.filter((d) => (at - d.t) / DAY < maxAge).filter((d, i, all) => {
    const prev = all[i - 1];
    const next = all[i + 1];
    if (!prev || !next) return true;
    const rise = d.y - Math.max(prev.y, next.y);
    return !(rise > stepBytes && Math.abs(next.y - prev.y) < rise / 2);
  });
  if (recent.length < MIN_DAYS) return null;
  // 3: segments split at big drops.
  let seg = 0;
  const days: Day[] = recent.map((d, i) => {
    if (i > 0 && d.y - recent[i - 1]!.y < -stepBytes) seg++;
    return { t: (d.t - at) / DAY, y: d.y, seg, w: halfLife === null ? 1 : 0.5 ** ((at - d.t) / DAY / halfLife) };
  });
  // 4: fit, drop far-out days once, fit again.
  const fit = pooledFit(days);
  if (!fit) return null;
  const abs = fit.residuals.map(Math.abs);
  const limit = Math.max(4 * 1.4826 * median(abs), 0.002 * total);
  const kept = days.filter((_, i) => abs[i]! <= limit);
  if (kept.length < days.length && kept.length >= MIN_DAYS) return pooledFit(kept) ?? fit;
  return fit;
}

const unknown = (at: number | null, used: number | null, total: number | null, spanDays = 0): Forecast => ({
  trend: "unknown",
  bytesPerDay: null,
  at,
  used,
  total,
  full90At: null,
  full100At: null,
  daysTo90: null,
  daysTo100: null,
  spanDays,
});

export function forecastStorage(samples: readonly RrdSample[]): Forecast {
  const pts: { t: number; used: number; total: number }[] = [];
  for (const s of samples) {
    const t = finite(s.time);
    const used = finite(s.used);
    const total = finite(s.total);
    if (t !== undefined && used !== undefined && used >= 0 && total !== undefined && total > 0) pts.push({ t, used, total });
  }
  // Ties on time are broken on the values, so the answer never depends on input order.
  pts.sort((a, b) => a.t - b.t || a.used - b.used || a.total - b.total);
  const last = pts.at(-1);
  if (!last) return unknown(null, null, null);
  const { t: at, used, total } = last;

  // 1-2: daily medians, counted back from the newest sample.
  const buckets = new Map<number, { ts: number[]; ys: number[] }>();
  for (const p of pts) {
    const age = (at - p.t) / DAY;
    if (age >= WINDOW_DAYS) continue;
    const k = Math.floor(age);
    const b = buckets.get(k) ?? { ts: [], ys: [] };
    b.ts.push(p.t);
    b.ys.push(p.used);
    buckets.set(k, b);
  }
  const daily = [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, b]) => ({ t: median(b.ts), y: median(b.ys) }));
  const spanDays = daily.length > 1 ? (daily.at(-1)!.t - daily[0]!.t) / DAY : 0;
  if (daily.length < MIN_DAYS || spanDays < MIN_SPAN_DAYS) return unknown(at, used, total, spanDays);

  // 3-4: the whole window weighted to the last week, and the last week alone; the steeper
  // of the two that is clearly positive wins, so growth that started recently is not
  // averaged away by flat weeks before it.
  const fits = [fitWindow(daily, at, total, WINDOW_DAYS, HALF_LIFE_DAYS), fitWindow(daily, at, total, RECENT_DAYS + 0.5, null)].filter(
    (f): f is Fit => f !== null,
  );
  if (!fits.length) return unknown(at, used, total, spanDays);
  const clear = fits.filter((f) => f.slope > 0 && (f.se === 0 || f.slope / f.se >= 2));
  const fit = clear.length ? clear.reduce((a, b) => (b.slope > a.slope ? b : a)) : fits[0]!;

  // 5: trend and dates from the newest sample.
  const rate = fit.slope; // bytes per day
  const out: Forecast = { ...unknown(at, used, total, Math.round(spanDays * 100) / 100), trend: "steady", bytesPerDay: Math.round(rate) };
  if (!clear.length || rate < (MIN_RATE_PCT / 100) * total) return out;
  const daysTo = (frac: number) => Math.round(Math.max(0, (frac * total - used) / rate) * 100) / 100;
  const d100 = daysTo(1);
  if (d100 > MAX_DAYS) return out;
  const d90 = daysTo(0.9);
  return {
    ...out,
    trend: "growing",
    daysTo90: d90,
    daysTo100: d100,
    full90At: Math.round(at + d90 * DAY),
    full100At: Math.round(at + d100 * DAY),
  };
}
