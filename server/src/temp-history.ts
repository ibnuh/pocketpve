/**
 * Temperature history. Proxmox keeps no RRD for temperatures, so PocketPVE samples each
 * host's `sensors` (over SSH, sharing the 10 s cache with the dashboard and the alerts) once
 * a minute and keeps RRD-style rings: fixed-size buckets per timeframe, each holding the
 * average and the peak of the samples that fell into it. Raw readings are first reduced to a
 * few series (CPU, drives, mainboard, …) so a busy host with 27 sensors stays small.
 *
 * Persisted to `<DATA_DIR>/temps.json` (atomic writes, every few minutes and on shutdown). A
 * missing or unreadable file starts an empty history: it is a cache, never worth refusing to
 * start over.
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./alerts/store.ts";
import type { Reading, SensorsResult } from "./sensors.ts";

export const TEMPS_FILE = "temps.json";

export type TempGroup = "cpu" | "drive" | "other";
export interface TempSeries {
  key: string;
  group: TempGroup;
  label: string;
  /** Sanitised limits (lm-sensors reports 0 or 65261 °C for limits a chip lacks). */
  high?: number;
  crit?: number;
}
export type Timeframe = "hour" | "day" | "week" | "month" | "year";

/** Bucket size (s) and how many buckets each ring keeps. */
export const TIERS = [
  { step: 60, keep: 1440 }, // 1 day of minutes: the hour and day charts
  { step: 1800, keep: 340 }, // a week of half hours
  { step: 7200, keep: 380 }, // a month of 2 h
  { step: 86400, keep: 370 }, // a year of days
] as const;
const TF: Record<Timeframe, { tier: number; span: number }> = {
  hour: { tier: 0, span: 3600 },
  day: { tier: 0, span: 86400 },
  week: { tier: 1, span: 7 * 86400 },
  month: { tier: 2, span: 31 * 86400 },
  year: { tier: 3, span: 366 * 86400 },
};
export const TIMEFRAMES = Object.keys(TF) as Timeframe[];

const MAX_SERIES = 16;

// ---------------------------------------------------------------------------------------
// Reducing raw readings to series
// ---------------------------------------------------------------------------------------

const limit = (v: number | undefined) => (v !== undefined && v > 0 && v < 200 ? v : undefined);

function chipKind(chip: string): { group: TempGroup; name: string; rank: number } | null {
  if (/^(coretemp|k10temp|zenpower|cpu_thermal)/.test(chip)) return { group: "cpu", name: "CPU", rank: 0 };
  if (/^nvme/.test(chip)) return { group: "drive", name: "NVMe", rank: 0 };
  if (/^(drivetemp|scsi)/.test(chip)) return { group: "drive", name: "Drive", rank: 1 };
  if (/wmi|^(nct|it8|f71|w83|asus|gigabyte)/.test(chip)) return { group: "other", name: "Mainboard", rank: 0 };
  if (/^(amdgpu|nouveau|nvidia|radeon|i915)/.test(chip)) return { group: "other", name: "GPU", rank: 1 };
  if (/^jc42/.test(chip)) return { group: "other", name: "Memory", rank: 2 };
  if (/^(pch_|r8169|igc|igb|ixgbe|mlx|iwlwifi|e1000)/.test(chip))
    return { group: "other", name: /^pch_/.test(chip) ? "Chipset" : "Network", rank: 3 };
  // ACPI thermal zones are firmware guesses (often a fixed 16.8 / 27.8 °C): not worth a line.
  return null;
}

/** The reading that stands for a CPU chip: the package / Tctl, else the hottest core. */
function cpuValue(rs: Reading[]): Reading {
  const pkg = rs.find((r) => /^(package|tctl|tdie|cpu)/i.test(r.label));
  if (pkg) return pkg;
  return rs.reduce((a, b) => (b.temp > a.temp ? b : a));
}

/** One value per series: a CPU chip, a drive (its Composite), and the hottest sensor of each
 *  other kind (mainboard, GPU, memory, …). Keys are stable across samples. */
export function summarize(readings: Reading[]): { series: TempSeries; value: number }[] {
  const byChip = new Map<string, Reading[]>();
  for (const r of readings) {
    if (!Number.isFinite(r.temp) || r.temp <= -40 || r.temp >= 200) continue;
    const list = byChip.get(r.chip) ?? [];
    list.push(r);
    byChip.set(r.chip, list);
  }
  const chips = [...byChip.keys()].sort();
  const out: { series: TempSeries; value: number; rank: number }[] = [];
  const counts = new Map<string, number>();
  const otherByName = new Map<string, { series: TempSeries; value: number; rank: number }>();
  for (const chip of chips) {
    const kind = chipKind(chip);
    if (!kind) continue;
    const rs = byChip.get(chip)!;
    if (kind.group === "other") {
      const hottest = rs.reduce((a, b) => (b.temp > a.temp ? b : a));
      const prev = otherByName.get(kind.name);
      if (!prev || hottest.temp > prev.value)
        otherByName.set(kind.name, {
          series: { key: `other:${kind.name.toLowerCase()}`, group: "other", label: kind.name, high: limit(hottest.high), crit: limit(hottest.crit) },
          value: hottest.temp,
          rank: kind.rank,
        });
      continue;
    }
    const r = kind.group === "cpu" ? cpuValue(rs) : (rs.find((x) => /composite/i.test(x.label)) ?? rs[0]!);
    const n = (counts.get(kind.name) ?? 0) + 1;
    counts.set(kind.name, n);
    out.push({
      series: { key: `${kind.group}:${chip}`, group: kind.group, label: kind.name, high: limit(r.high), crit: limit(r.crit) },
      value: r.temp,
      rank: kind.rank,
    });
  }
  // Number repeated names ("NVMe 1", "NVMe 2"), in chip order.
  const seen = new Map<string, number>();
  for (const o of out) {
    if ((counts.get(o.series.label) ?? 0) < 2) continue;
    const i = (seen.get(o.series.label) ?? 0) + 1;
    seen.set(o.series.label, i);
    o.series.label = `${o.series.label} ${i}`;
  }
  const others = [...otherByName.values()].sort((a, b) => a.rank - b.rank);
  return [...out, ...others].slice(0, MAX_SERIES).map(({ series, value }) => ({ series, value }));
}

// ---------------------------------------------------------------------------------------
// Rings
// ---------------------------------------------------------------------------------------

const r1 = (v: number) => Math.round(v * 10) / 10;

/** A finished bucket: start time (s) and per series [average, peak]. */
type Row = [number, Record<string, [number, number]>];
interface Ring {
  rows: Row[];
  /** The bucket being filled: start time and per series [sum, count, peak]. */
  cur: { t: number; acc: Record<string, [number, number, number]> } | null;
}
export interface HostHistory {
  /** Time (s) of the first sample ever recorded. */
  first: number | null;
  series: Record<string, TempSeries>;
  rings: Ring[];
}

const emptyHost = (): HostHistory => ({ first: null, series: {}, rings: TIERS.map(() => ({ rows: [], cur: null })) });

function closeBucket(ring: Ring, keep: number) {
  const cur = ring.cur;
  if (!cur) return;
  const v: Record<string, [number, number]> = {};
  for (const [k, [sum, n, peak]] of Object.entries(cur.acc)) if (n > 0) v[k] = [r1(sum / n), r1(peak)];
  if (Object.keys(v).length) ring.rows.push([cur.t, v]);
  if (ring.rows.length > keep) ring.rows.splice(0, ring.rows.length - keep);
  ring.cur = null;
}

/** Adds one sample (time in seconds) to every ring. */
export function addSample(h: HostHistory, at: number, values: { series: TempSeries; value: number }[]) {
  h.first ??= at;
  for (const { series } of values) h.series[series.key] = series;
  TIERS.forEach(({ step, keep }, i) => {
    const ring = h.rings[i]!;
    const t = Math.floor(at / step) * step;
    if (ring.cur && ring.cur.t !== t) closeBucket(ring, keep);
    ring.cur ??= { t, acc: {} };
    for (const { series, value } of values) {
      const a = (ring.cur.acc[series.key] ??= [0, 0, -Infinity]);
      a[0] += value;
      a[1] += 1;
      a[2] = Math.max(a[2], value);
    }
  });
}

export interface HistoryResponse {
  /** false: this host has no SSH_TARGET (or no history service). */
  available: boolean;
  step: number;
  series: TempSeries[];
  /** One row per bucket, gaps filled with rows that carry no values: `time` plus `<key>`
   *  (average) and `<key>:max` (peak), the same shape as Proxmox's rrddata. */
  rows: Record<string, number>[];
  /** Time (s) of the oldest sample this host has, or null when none yet. */
  since: number | null;
}

/** The rows of one timeframe, with the bucket being filled as the newest row. */
export function query(h: HostHistory | undefined, tf: Timeframe, now: number): Omit<HistoryResponse, "available"> {
  const { tier, span } = TF[tf];
  const step = TIERS[tier]!.step;
  if (!h) return { step, series: [], rows: [], since: null };
  const ring = h.rings[tier]!;
  const from = now - span;
  const byT = new Map<number, Record<string, [number, number]>>();
  // Nothing after now: a bucket from a clock that ran ahead would otherwise make the gap fill
  // below emit a row for every step up to it. Such buckets are kept, not deleted: the process
  // cannot tell "the clock was ahead" from "the clock is behind right now" (a box without an
  // RTC before NTP syncs), and deleting would lose real history. They age out of the ring.
  for (const [t, v] of ring.rows) if (t >= from - step && t <= now) byT.set(t, v);
  if (ring.cur && ring.cur.t <= now) {
    const v: Record<string, [number, number]> = {};
    for (const [k, [sum, n, peak]] of Object.entries(ring.cur.acc)) if (n > 0) v[k] = [r1(sum / n), r1(peak)];
    byT.set(ring.cur.t, v);
  }
  const used = new Set<string>();
  for (const v of byT.values()) for (const k in v) used.add(k);
  const times = [...byT.keys()].sort((a, b) => a - b);
  const rows: Record<string, number>[] = [];
  if (times.length) {
    const first = Math.max(times[0]!, Math.floor(from / step) * step);
    const last = times[times.length - 1]!;
    // `<key>:max` made once per series, not once per row.
    const maxKey = new Map<string, string>();
    for (const k of used) maxKey.set(k, `${k}:max`);
    for (let t = first; t <= last; t += step) {
      const row: Record<string, number> = { time: t };
      const v = byT.get(t);
      if (v)
        for (const k in v) {
          const pair = v[k]!;
          row[k] = pair[0];
          row[maxKey.get(k)!] = pair[1];
        }
      rows.push(row);
    }
  }
  // The first sample, unless the year ring has since dropped it.
  const oldest = h.rings[h.rings.length - 1]!.rows[0]?.[0];
  const since = h.first === null ? null : Math.min(now, oldest !== undefined ? Math.max(h.first, oldest) : h.first);
  const series = Object.values(h.series).filter((s) => used.has(s.key));
  return { step, series, rows, since };
}

// ---------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keeps what has the right shape; anything else starts empty. */
export function normalizeHost(raw: unknown): HostHistory {
  const h = emptyHost();
  if (!isRecord(raw)) return h;
  if (typeof raw.first === "number") h.first = raw.first;
  if (isRecord(raw.series))
    for (const [k, s] of Object.entries(raw.series))
      if (isRecord(s) && typeof s.label === "string" && (s.group === "cpu" || s.group === "drive" || s.group === "other"))
        h.series[k] = {
          key: k,
          group: s.group,
          label: s.label,
          high: typeof s.high === "number" ? s.high : undefined,
          crit: typeof s.crit === "number" ? s.crit : undefined,
        };
  if (Array.isArray(raw.rings))
    TIERS.forEach(({ keep }, i) => {
      const r = (raw.rings as unknown[])[i];
      if (!isRecord(r)) return;
      if (Array.isArray(r.rows))
        h.rings[i]!.rows = r.rows
          .filter((row): row is Row => Array.isArray(row) && typeof row[0] === "number" && isRecord(row[1]))
          .slice(-keep);
      if (isRecord(r.cur) && typeof r.cur.t === "number" && isRecord(r.cur.acc)) h.rings[i]!.cur = r.cur as Ring["cur"];
    });
  // Files from before `first` was kept: the minute ring's oldest bucket is the best guess.
  h.first ??= h.rings[0]!.rows[0]?.[0] ?? h.rings[0]!.cur?.t ?? null;
  return h;
}

export interface TempHistory {
  /** The same object until the answer changes, so it is serialised once (never mutate it). */
  query(hostId: string, tf: Timeframe): HistoryResponse;
  start(): void;
  stop(): void;
  flush(): Promise<void>;
}

export interface SampledHost {
  id: string;
  /** Hosts without SSH have no sensors to sample. */
  hasSensors: boolean;
  sensors: () => Promise<SensorsResult>;
}

const SAMPLE_MS = 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const FLUSH_MS = 5 * 60_000;

export async function createTempHistory(opts: {
  dir: string | null;
  hosts: SampledHost[];
  now?: () => number;
}): Promise<TempHistory> {
  const now = opts.now ?? Date.now;
  const file = opts.dir ? join(opts.dir, TEMPS_FILE) : null;
  const data = new Map<string, HostHistory>();
  if (file) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (isRecord(raw) && isRecord(raw.hosts)) for (const [id, h] of Object.entries(raw.hosts)) data.set(id, normalizeHost(h));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`Temperature history: starting empty (${(e as Error).message})`);
    }
  }
  let dirty = false;
  /** The last answer per host and timeframe: a day of minutes is slow to build and to send. */
  const answers = new Map<string, { of: string; answer: HistoryResponse }>();
  let samples = 0;
  let writing: Promise<void> = Promise.resolve();
  const timers = new Set<NodeJS.Timeout>();
  let running = false;

  const flush = (): Promise<void> => {
    if (!file || !dirty) return writing;
    dirty = false;
    const text = JSON.stringify({ version: 1, hosts: Object.fromEntries(data) });
    writing = writing
      .then(() => mkdir(opts.dir!, { recursive: true, mode: 0o700 }))
      .then(() => writeAtomic(file, text))
      .catch((e: Error) => {
        dirty = true;
        console.warn(`Temperature history: cannot save ${TEMPS_FILE}: ${e.message}`);
      });
    return writing;
  };

  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref();
    timers.add(t);
  };

  async function sampleOnce(host: SampledHost): Promise<boolean> {
    const r = await host.sensors();
    if (!r.available) return false;
    const values = summarize(r.readings);
    if (!values.length) return true;
    let h = data.get(host.id);
    if (!h) data.set(host.id, (h = emptyHost()));
    addSample(h, Math.floor(now() / 1000), values);
    samples++;
    dirty = true;
    return true;
  }

  function loop(host: SampledHost, failures: number) {
    if (!running) return;
    void sampleOnce(host)
      .catch(() => false)
      .then((ok) => {
        // An unreachable (sleeping) host is retried less and less often, up to every 15 min.
        const next = ok ? 0 : failures + 1;
        later(() => loop(host, next), ok ? SAMPLE_MS : Math.min(MAX_BACKOFF_MS, SAMPLE_MS * 2 ** next));
      });
  }

  return {
    query(hostId, tf) {
      const host = opts.hosts.find((h) => h.id === hostId);
      const s = Math.floor(now() / 1000);
      // Between two samples the rows only move at a bucket boundary (and just after it).
      const step = TIERS[TF[tf].tier]!.step;
      const of = `${samples} ${Math.floor(s / step)} ${s % step === 0}`;
      const key = `${tf} ${hostId}`;
      const last = answers.get(key);
      if (last?.of === of) return last.answer;
      const answer = { available: !!host?.hasSensors, ...query(data.get(hostId), tf, s) };
      // `since` follows the clock while the clock is behind the first sample: not kept then.
      if (host && answer.since !== s) answers.set(key, { of, answer });
      return answer;
    },
    start() {
      if (running) return;
      running = true;
      opts.hosts.filter((h) => h.hasSensors).forEach((h, i) => later(() => loop(h, 0), 2000 + i * 1500));
      const tick = () => {
        void flush();
        if (running) later(tick, FLUSH_MS);
      };
      later(tick, FLUSH_MS);
    },
    stop() {
      running = false;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
    flush,
  };
}
