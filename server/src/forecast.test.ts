import { describe, expect, it } from "vitest";
import { DAY, forecastStorage, type RrdSample } from "./forecast.ts";

const GiB = 1024 ** 3;
const TOTAL = 400 * GiB;
const NOW = 1_800_000_000;
const STEP = 1800; // PVE's month timeframe: one sample per 30 minutes

/** `days` of half-hourly samples ending at NOW; `used(ageDays)` gives the value, null for a gap. */
function series(days: number, used: (age: number, i: number) => number | null, total = TOTAL): RrdSample[] {
  const n = Math.floor((days * DAY) / STEP);
  const out: RrdSample[] = [];
  for (let i = n; i >= 0; i--) {
    const t = NOW - i * STEP;
    const u = used((NOW - t) / DAY, i);
    out.push(u === null ? { time: t } : { time: t, used: u, total });
  }
  return out;
}

/** Deterministic noise in [-1, 1). */
const noise = (i: number) => ((i * 2654435761) % 1000) / 500 - 1;

describe("forecastStorage", () => {
  it("is unknown without samples or with too little history", () => {
    expect(forecastStorage([]).trend).toBe("unknown");
    expect(forecastStorage([{ time: NOW }]).at).toBeNull();
    const short = forecastStorage(series(3, (age) => 100 * GiB + (3 - age) * GiB));
    expect(short.trend).toBe("unknown");
    expect(short.used).toBeCloseTo(103 * GiB, -3);
    expect(short.daysTo100).toBeNull();
  });

  it("ignores samples without a size", () => {
    const f = forecastStorage(series(20, () => 50 * GiB, 0));
    expect(f).toMatchObject({ trend: "unknown", total: null });
  });

  it("calls a flat series steady", () => {
    const f = forecastStorage(series(30, () => 200 * GiB));
    expect(f.trend).toBe("steady");
    expect(f.bytesPerDay).toBeCloseTo(0, -3);
    expect(f.full100At).toBeNull();
  });

  it("projects a growing series from the newest sample", () => {
    // 2 GiB a day, 200 GiB now: 90 % (360 GiB) in 80 days, full in 100.
    const f = forecastStorage(series(30, (age) => 200 * GiB - age * 2 * GiB));
    expect(f.trend).toBe("growing");
    expect(f.bytesPerDay! / GiB).toBeCloseTo(2, 3);
    expect(f.daysTo90).toBeCloseTo(80, 1);
    expect(f.daysTo100).toBeCloseTo(100, 1);
    expect(f.full100At).toBe(Math.round(NOW + f.daysTo100! * DAY));
  });

  it("calls a shrinking series steady, without dates", () => {
    const f = forecastStorage(series(30, (age) => 200 * GiB + age * GiB));
    expect(f.trend).toBe("steady");
    expect(f.bytesPerDay!).toBeLessThan(0);
    expect(f.daysTo100).toBeNull();
  });

  it("finds the trend under noise, and calls pure noise steady", () => {
    const noisy = forecastStorage(series(30, (age, i) => 200 * GiB - age * GiB + noise(i) * 3 * GiB));
    expect(noisy.trend).toBe("growing");
    expect(noisy.bytesPerDay! / GiB).toBeGreaterThan(0.8);
    expect(noisy.bytesPerDay! / GiB).toBeLessThan(1.2);
    const flat = forecastStorage(series(30, (_age, i) => 200 * GiB + noise(i) * 3 * GiB));
    expect(flat.trend).toBe("steady");
  });

  it("does not let a one-off cleanup hide the growth", () => {
    // 1 GiB a day, minus 60 GiB deleted 12 days ago: plain regression would call it shrinking.
    const f = forecastStorage(series(30, (age) => 300 * GiB - age * GiB + (age > 12 ? 60 * GiB : 0)));
    expect(f.trend).toBe("growing");
    expect(f.bytesPerDay! / GiB).toBeCloseTo(1, 1);
    expect(f.daysTo100).toBeCloseTo(100, 0);
  });

  it("ignores a short spike (a temporary file)", () => {
    const f = forecastStorage(series(30, (age) => 200 * GiB - age * GiB + (age > 5 && age < 5.1 ? 150 * GiB : 0)));
    expect(f.bytesPerDay! / GiB).toBeCloseTo(1, 1);
  });

  it("drops a day that is far off the line", () => {
    // A whole day reading 80 GiB high (a backup that sat there for a day), then gone again.
    const f = forecastStorage(series(30, (age) => 200 * GiB - age * GiB + (age > 3 && age < 4 ? 80 * GiB : 0)));
    expect(f.trend).toBe("growing");
    expect(f.bytesPerDay! / GiB).toBeCloseTo(1, 0);
  });

  it("bridges gaps without bias", () => {
    // Nothing recorded for days 8 to 18 (host off), 1.5 GiB a day throughout.
    const f = forecastStorage(series(30, (age) => (age > 8 && age < 18 ? null : 200 * GiB - age * 1.5 * GiB)));
    expect(f.trend).toBe("growing");
    expect(f.bytesPerDay! / GiB).toBeCloseTo(1.5, 2);
    // Every other sample missing works too.
    const sparse = forecastStorage(series(30, (age, i) => (i % 2 ? null : 200 * GiB - age * 1.5 * GiB)));
    expect(sparse.bytesPerDay! / GiB).toBeCloseTo(1.5, 2);
  });

  it("weighs the last week most", () => {
    // Flat for three weeks, then 5 GiB a day for the last 9 days.
    const f = forecastStorage(series(30, (age) => 200 * GiB + Math.max(0, 9 - age) * 5 * GiB));
    expect(f.trend).toBe("growing");
    expect(f.bytesPerDay! / GiB).toBeGreaterThan(3);
  });

  it("says when 90 % is already passed", () => {
    const f = forecastStorage(series(30, (age) => 380 * GiB - age * 0.5 * GiB));
    expect(f.daysTo90).toBe(0);
    expect(f.full90At).toBe(NOW);
    expect(f.daysTo100).toBeCloseTo(40, 1);
  });

  it("calls very slow growth steady", () => {
    const f = forecastStorage(series(30, (age) => 10 * GiB - age * 0.01 * GiB));
    expect(f.trend).toBe("steady");
    expect(f.daysTo100).toBeNull();
  });

  it("reads numbers sent as strings", () => {
    const f = forecastStorage(series(30, (age) => 200 * GiB - age * 2 * GiB).map((s) => ({ ...s, used: s.used === undefined ? undefined : String(s.used) })));
    expect(f.trend).toBe("growing");
  });
});
