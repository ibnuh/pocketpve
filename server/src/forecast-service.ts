/**
 * Storage forecasts of every host, cached: each storage's RRD (`timeframe=month`) is read at
 * most once per FORECAST_TTL_MS (once per FORECAST_RETRY_MS after a failure), one request at
 * a time per host, and concurrent callers share the request. The alert checker, the overview
 * and `GET /api/forecast/storage` all read from here.
 */
import { forecastStorage, type Forecast } from "./forecast.ts";
import type { Pve } from "./pve.ts";

export const FORECAST_TTL_MS = 3600_000;
export const FORECAST_RETRY_MS = 5 * 60_000;

export interface ForecastHost {
  id: string;
  pve: Pve;
}

export interface StorageRef {
  node: string;
  storage: string;
}

export interface StorageForecast extends Forecast {
  node: string;
  storage: string;
  /** When the RRD was read (epoch ms). */
  checkedAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Active storages of a `cluster/resources` answer. */
export function activeStorages(resources: unknown): StorageRef[] {
  return (Array.isArray(resources) ? resources.filter(isRecord) : [])
    .filter((r) => r.type === "storage" && typeof r.storage === "string" && typeof r.node === "string" && (r.status === undefined || r.status === "available"))
    .map((r) => ({ node: String(r.node), storage: String(r.storage) }));
}

export function createStorageForecasts({ now = Date.now, ttlMs = FORECAST_TTL_MS, retryMs = FORECAST_RETRY_MS }: { now?: () => number; ttlMs?: number; retryMs?: number } = {}) {
  /** `<host>\n<node>/<storage>` -> the latest forecast. */
  const cache = new Map<string, StorageForecast>();
  const failedAt = new Map<string, number>();
  const pending = new Map<string, Promise<void>>();
  /** Per host: the tail of its request chain, so requests to one host never overlap. */
  const tails = new Map<string, Promise<unknown>>();
  const key = (hostId: string, r: StorageRef) => `${hostId}\n${r.node}/${r.storage}`;

  function fetchOne(host: ForecastHost, r: StorageRef): Promise<void> {
    const k = key(host.id, r);
    const running = pending.get(k);
    if (running) return running;
    const path = `nodes/${encodeURIComponent(r.node)}/storage/${encodeURIComponent(r.storage)}/rrddata?timeframe=month&cf=AVERAGE`;
    const job = (tails.get(host.id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => host.pve.request("GET", path))
      .then(({ data }) => {
        const rows = Array.isArray(data) ? data.filter(isRecord) : [];
        cache.set(k, { node: r.node, storage: r.storage, ...forecastStorage(rows), checkedAt: now() });
        failedAt.delete(k);
      })
      .catch((e: Error) => {
        failedAt.set(k, now());
        console.warn(`forecast: ${host.id}: ${r.node}/${r.storage}: ${e.message}`);
      })
      .finally(() => pending.delete(k));
    pending.set(k, job);
    tails.set(host.id, job);
    return job;
  }

  const due = (hostId: string, r: StorageRef, at: number) => {
    const k = key(hostId, r);
    const hit = cache.get(k);
    const failed = failedAt.get(k);
    if (failed !== undefined && at - failed < retryMs) return false;
    return !hit || at - hit.checkedAt >= ttlMs;
  };

  return {
    /**
     * Reads the RRD of the storages whose forecast is missing or older than the TTL, then
     * returns the forecasts of `refs` that exist (a storage that failed and has no older
     * forecast is left out). `refs` is the host's full list: other storages are forgotten.
     */
    async ensure(host: ForecastHost, refs: readonly StorageRef[]): Promise<StorageForecast[]> {
      const at = now();
      const wanted = new Set(refs.map((r) => key(host.id, r)));
      for (const map of [cache, failedAt]) for (const k of map.keys()) if (k.startsWith(`${host.id}\n`) && !wanted.has(k)) map.delete(k);
      await Promise.all(refs.filter((r) => due(host.id, r, at)).map((r) => fetchOne(host, r)));
      return refs.map((r) => cache.get(key(host.id, r))).filter((f): f is StorageForecast => f !== undefined);
    },
    /** What is cached for a host, without reading anything. */
    cached(hostId: string): StorageForecast[] {
      return [...cache.entries()].filter(([k]) => k.startsWith(`${hostId}\n`)).map(([, f]) => f);
    },
  };
}

export type StorageForecasts = ReturnType<typeof createStorageForecasts>;

/** The growing storage that fills up first, or null. */
export function soonestFull(list: readonly StorageForecast[]): StorageForecast | null {
  let best: StorageForecast | null = null;
  for (const f of list)
    if (f.trend === "growing" && f.daysTo100 !== null && (best === null || f.daysTo100 < (best.daysTo100 ?? Infinity))) best = f;
  return best;
}
