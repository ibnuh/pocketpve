/** Formatting helpers. All of them accept missing/NaN input and render a dash instead of
 *  "NaN" or "undefined": stopped guests report 0 or omit most fields. */

export const DASH = "–";

function ok(n: number | null | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

export const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

export function scale(n: number): { value: number; idx: number } {
  let value = Math.abs(n);
  let idx = 0;
  while (value >= 1024 && idx < UNITS.length - 1) {
    value /= 1024;
    idx++;
  }
  return { value: n < 0 ? -value : value, idx };
}

function digitsFor(value: number, idx: number): number {
  if (idx === 0) return 0;
  const a = Math.abs(value);
  return a >= 100 ? 0 : a >= 10 ? 1 : 2;
}

/** `value` with the decimals for its size, chosen on the ROUNDED number: 99.96 rounds to
 *  "100", not "100.0" (three significant digits, also at 10 and 100). */
function fixedFor(value: number, idx: number): string {
  let digits = digitsFor(value, idx);
  let out = value.toFixed(digits);
  while (digits > 0 && digitsFor(Number(out), idx) < digits) {
    digits = digitsFor(Number(out), idx);
    out = value.toFixed(digits);
  }
  return out;
}

/** 1536 -> "1.50 KiB". Binary units, three significant digits. */
export function formatBytes(n: number | null | undefined): string {
  if (!ok(n)) return DASH;
  const { value, idx } = scale(n);
  let v = value;
  let i = idx;
  // 1023.99 would round to "1024": bump the unit instead.
  if (Math.abs(Number(fixedFor(v, i))) >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${fixedFor(v, i)} ${UNITS[i]}`;
}

/** "1.2 / 2.0 GiB" with a shared unit taken from the total. */
export function formatBytesPair(used: number | null | undefined, total: number | null | undefined): string {
  if (!ok(total) || total <= 0) return ok(used) ? formatBytes(used) : DASH;
  let { idx } = scale(total);
  const digits = (x: number, i: number) => (i === 0 ? 0 : x >= 100 ? 0 : 1);
  // A total that rounds to 1024 of its unit ("1024 KiB") moves up one, as in formatBytes.
  const t0 = total / 1024 ** idx;
  if (Number(t0.toFixed(digits(t0, idx))) >= 1024 && idx < UNITS.length - 1) idx++;
  const div = 1024 ** idx;
  const t = total / div;
  const d = digits(t, idx);
  const u = ok(used) ? (used / div).toFixed(d) : DASH;
  return `${u} / ${t.toFixed(d)} ${UNITS[idx]}`;
}

/** Fraction (0..1) -> "42%" / "4.2%". Values are clamped at 0; no upper clamp. */
export function formatPercent(fraction: number | null | undefined, digits?: number): string {
  if (!ok(fraction)) return DASH;
  const p = Math.max(0, fraction * 100);
  const d = digits ?? (p < 10 ? 1 : 0);
  return `${p.toFixed(d)}%`;
}

/** used/total as a fraction in 0..1, or undefined when it cannot be computed. */
export function ratio(used: number | null | undefined, total: number | null | undefined): number | undefined {
  if (!ok(used) || !ok(total) || total <= 0) return undefined;
  return Math.min(1, Math.max(0, used / total));
}

/** Seconds -> "12d 4h", "3h 12m", "4m 10s", "42s". compact: largest unit only ("12d"). */
export function formatUptime(seconds: number | null | undefined, compact = false): string {
  if (!ok(seconds) || seconds <= 0) return DASH;
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (compact) return d > 0 ? `${d}d` : h > 0 ? `${h}h` : m > 0 ? `${m}m` : `${s}s`;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/** Duration between two epoch-second stamps: "1m 12s". */
export function formatDuration(seconds: number | null | undefined): string {
  if (!ok(seconds) || seconds < 0) return DASH;
  if (seconds < 1) return "<1s";
  return formatUptime(seconds);
}

/** Epoch milliseconds -> "just now", "12 s ago", "5 min ago", "3 h ago", "2 d ago". */
export function formatRelative(tsMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (!ok(tsMs) || tsMs <= 0) return DASH;
  const diff = Math.round((nowMs - tsMs) / 1000);
  // The screen's clock ticks every 15 to 60 s and the host's runs its own way: what happened a
  // moment "after now" happened just now.
  if (diff < -120) return "in the future";
  if (diff < 5) return "just now";
  if (diff < 60) return `${diff} s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
}

/** The "updated …" age of polled data, in steps no finer than the shared freshness clock's
 *  10 s tick: "just now" under 10 s, then "10 s ago" … "50 s ago", then `formatRelative`'s
 *  minutes, hours and days. A timestamp newer than `nowMs` (a poll that landed between two
 *  ticks) reads "just now". */
export function formatAge(tsMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (!ok(tsMs) || tsMs <= 0) return DASH;
  const diff = Math.max(0, nowMs - tsMs) / 1000;
  if (diff < 10) return "just now";
  if (diff < 60) return `${Math.floor(diff / 10) * 10} s ago`;
  return formatRelative(tsMs, nowMs);
}

/** Time until `untilMs` -> "under 1 min", "42 min", "7 h 12 min", "6 d 23 h". */
export function formatTimeLeft(untilMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (!ok(untilMs)) return DASH;
  const min = Math.ceil((untilMs - nowMs) / 60_000);
  if (min <= 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** Epoch seconds -> local "20 Nov, 14:05" (year added when it is not the current one). */
export function formatDateTime(epochSeconds: number | null | undefined): string {
  if (!ok(epochSeconds) || epochSeconds <= 0) return DASH;
  const d = new Date(epochSeconds * 1000);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: sameYear ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface CounterSample {
  /** Milliseconds */
  t: number;
  value: number | null | undefined;
}

/** Per-second rate from two samples of a cumulative counter.
 *  Returns undefined when it cannot be known: missing sample, no time passed, or the
 *  counter went backwards (guest restarted). */
export function rate(prev: CounterSample | undefined, next: CounterSample | undefined): number | undefined {
  if (!prev || !next || !ok(prev.value) || !ok(next.value)) return undefined;
  const dt = (next.t - prev.t) / 1000;
  if (!(dt > 0)) return undefined;
  const dv = next.value - prev.value;
  if (dv < 0) return undefined;
  return dv / dt;
}

/** Bytes per second -> "1.2 MiB/s". */
export function formatRate(bytesPerSecond: number | null | undefined): string {
  if (!ok(bytesPerSecond)) return DASH;
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatTemp(celsius: number | null | undefined): string {
  if (!ok(celsius)) return DASH;
  return `${Math.round(celsius)}°C`;
}

/** "pve-manager/9.2.1/abcdef" -> "9.2.1" */
export function shortPveVersion(v: string | null | undefined): string {
  if (!v) return DASH;
  const m = /\/([^/]+)\//.exec(v) ?? /\/([^/]+)$/.exec(v);
  return m?.[1] ?? v;
}

/** Chart axis for byte values: the largest tick and the step between ticks, both powers of
 *  two (1, 2, 4 … 512 B/KiB/MiB/GiB …), so the labels read "512 MiB", "1 GiB", "1.5 GiB".
 *  `maxTicks` is the most intervals that fit the plot height. */
export function binaryTicks(max: number, maxTicks = 4): { step: number; max: number } {
  const n = Math.max(1, Math.floor(maxTicks));
  // An all-zero (or missing) series still gets a readable axis.
  const top = Number.isFinite(max) && max > 0 ? max : 1024;
  let step = 2 ** Math.max(0, Math.ceil(Math.log2(top / n)));
  // Float error near an exact power of two: take the smaller step when it still fits.
  if (step > 1 && Math.ceil(top / (step / 2)) <= n) step /= 2;
  return { step, max: Math.ceil(top / step) * step };
}

/** Axis label for a byte value: like formatBytes without trailing zeros ("1 GiB", "1.5 GiB"). */
export function formatBytesTick(n: number | null | undefined): string {
  return formatBytes(n).replace(/\.0+(?=\s)|(\.\d*?[1-9])0+(?=\s)/, "$1");
}
