/** Storage fill forecasts (`GET /api/forecast/storage`, docs/app-api.md#storage-forecast):
 *  the query, the wording and the projected line on the usage chart. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { app } from "./api.ts";
import { readAhead, useSession } from "./queries.ts";

export interface StorageForecast {
  node: string;
  storage: string;
  /** `unknown`: not enough history yet. */
  trend: "growing" | "steady" | "unknown";
  bytesPerDay: number | null;
  /** The newest RRD sample (epoch seconds) and its usage. */
  at: number | null;
  used: number | null;
  total: number | null;
  full90At: number | null;
  full100At: number | null;
  daysTo90: number | null;
  daysTo100: number | null;
  spanDays: number;
  /** When the server read the RRD (epoch ms); it does so at most hourly. */
  checkedAt: number;
}

/** Hints ("full in ~9 d") are shown below this many days. */
export const HINT_DAYS = 60;

/** Per host (the request names it): under ["host"], so a host switch drops it. */
export const forecastKey = ["host", "forecast", "storage"] as const;

export const forecastQuery = {
  queryKey: forecastKey,
  queryFn: ({ signal, meta }: QueryFunctionContext) =>
    app.get<{ storages: StorageForecast[] }>("forecast/storage", signal, readAhead(meta)).then((r) => r.storages),
};

export function useStorageForecasts(): UseQueryResult<StorageForecast[]> {
  const me = useSession();
  return useQuery({
    ...forecastQuery,
    enabled: !!me,
    // The server reads the RRD hourly; asking more often only re-sends the same answer.
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
    placeholderData: keepPreviousData,
  });
}

export function findForecast(list: StorageForecast[] | undefined, node: string | undefined, storage: string): StorageForecast | undefined {
  return list?.find((f) => f.storage === storage && (node === undefined || f.node === node));
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/** "1.2 GiB", "16 GiB", "350 MiB": one decimal below ten, for rates. */
export function shortBytes(n: number): string {
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  if (Math.round(v) >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const s = v < 10 && i > 0 ? v.toFixed(1) : String(Math.round(v));
  return `${n < 0 ? "-" : ""}${s} ${UNITS[i]}`;
}

/** "about 23 days", "about 1 day", "under a day". */
export function aboutDays(days: number): string {
  if (days < 1) return "under a day";
  const d = Math.round(days);
  return `about ${d} ${d === 1 ? "day" : "days"}`;
}

/** What the short hint needs (the overview sends only this much). */
export type ForecastBrief = Pick<StorageForecast, "trend" | "daysTo100" | "bytesPerDay">;

const growing = <T extends ForecastBrief>(f: T | undefined): f is T & { daysTo100: number; bytesPerDay: number } =>
  !!f && f.trend === "growing" && f.daysTo100 !== null && f.bytesPerDay !== null;

/** "full in ~9 d" for list rows and meters, only when it is under HINT_DAYS away. */
export function fullHint(f: ForecastBrief | undefined): string | undefined {
  if (!growing(f) || f.daysTo100 >= HINT_DAYS) return undefined;
  if (f.daysTo100 <= 0) return "full now";
  return f.daysTo100 < 1 ? "full in <1 d" : `full in ~${Math.round(f.daysTo100)} d`;
}

/** How urgent a forecast is, for colour plus icon (same thresholds as the default alert rule). */
export function forecastLevel(f: ForecastBrief | undefined): "normal" | "warn" | "crit" {
  if (!growing(f)) return "normal";
  return f.daysTo100 <= 3 ? "crit" : f.daysTo100 <= 14 ? "warn" : "normal";
}

/** "Steady", "Growing about 1.2 GiB/day", "Not enough data". */
export function trendLabel(f: StorageForecast | undefined): string {
  if (!f || f.trend === "unknown") return "Not enough data";
  if (f.trend === "steady") return "Steady";
  return `Growing about ${shortBytes(f.bytesPerDay ?? 0)}/day`;
}

/** The forecast card's headline: "Full in about 23 days at +1.2 GiB/day; 90% in 4 days". */
export function forecastSentence(f: StorageForecast | undefined): string {
  if (!growing(f)) return trendLabel(f);
  const rate = `+${shortBytes(f.bytesPerDay)}/day`;
  if (f.daysTo100 <= 0) return `Full, still growing at ${rate}`;
  const head = `Full in ${aboutDays(f.daysTo100)} at ${rate}`;
  if (f.daysTo90 === null) return head;
  return f.daysTo90 <= 0 ? `${head}; already past 90%` : `${head}; 90% in ${aboutDays(f.daysTo90).replace(/^about /, "")}`;
}

export interface Projection {
  /** Epoch seconds, starting at the anchor. */
  x: number[];
  y: number[];
}

/**
 * The dashed line on the usage chart: from the newest point of the history (so it joins the
 * line) at the forecast's rate, until 100 % or `horizon` seconds, whichever comes first.
 * Empty unless the storage is growing.
 */
export function projectUsage(
  f: StorageForecast | undefined,
  anchor: { time: number; used: number; total: number } | undefined,
  horizon: number,
  points = 12,
): Projection {
  if (!growing(f) || !anchor || !(horizon > 0) || f.bytesPerDay <= 0) return { x: [], y: [] };
  const perSec = f.bytesPerDay / 86_400;
  const toFull = Math.max(0, (anchor.total - anchor.used) / perSec);
  const end = Math.min(horizon, toFull);
  if (end <= 0) return { x: [], y: [] };
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 0; i <= points; i++) {
    const dt = (end * i) / points;
    const t = Math.round(anchor.time + dt);
    // Whole seconds: a projection only seconds long would repeat x values. Keep the first
    // point of each second, except that the endpoint (the full value) replaces its second's.
    if (x.length > 0 && t <= x[x.length - 1]!) {
      if (i < points || x.length === 1) continue;
      x.pop();
      y.pop();
    }
    x.push(t);
    y.push(Math.min(anchor.total, anchor.used + perSec * dt));
  }
  return { x, y };
}

export interface UsageChart {
  x: number[];
  /** Used, total and (when there is a projection) the projected usage. */
  y: (number | null)[][];
  projected: boolean;
}

/**
 * The usage history with the projection appended: used stops at the newest sample, total
 * carries on flat (so the dashed line visibly meets it) and the projection starts at the
 * newest used value. `horizonShare` limits the projection to that share of the history's
 * span, so the history keeps most of the width.
 */
export function usageChart(
  rows: { time: number; used?: number | null; total?: number | null }[],
  f: StorageForecast | undefined,
  horizonShare = 0,
): UsageChart {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const x = rows.map((r) => r.time);
  const used = rows.map((r) => num(r.used));
  const total = rows.map((r) => num(r.total));
  let a = rows.length - 1;
  while (a >= 0 && (used[a] === null || total[a] === null)) a--;
  const span = x.length > 1 ? (x[x.length - 1] ?? 0) - (x[0] ?? 0) : 0;
  const anchor = a >= 0 ? { time: x[a]!, used: used[a]!, total: total[a]! } : undefined;
  const proj = horizonShare > 0 ? projectUsage(f, anchor, span * horizonShare) : { x: [], y: [] };
  if (proj.x.length < 2) return { x, y: [used, total], projected: false };
  // Trailing empty samples (PVE's newest row is often blank) give way to the projection.
  const n = a + 1;
  const extra = proj.x.slice(1);
  const forecast: (number | null)[] = x.slice(0, n).map((_, i) => (i === a ? anchor!.used : null));
  return {
    x: [...x.slice(0, n), ...extra],
    y: [
      [...used.slice(0, n), ...extra.map(() => null)],
      [...total.slice(0, n), ...extra.map(() => anchor!.total)],
      [...forecast, ...proj.y.slice(1)],
    ],
    projected: true,
  };
}
