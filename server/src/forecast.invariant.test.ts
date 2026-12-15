// Invariants of the storage fill forecast (docs/invariants.md, rows F1-F4).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY, MAX_DAYS, forecastStorage, type Forecast, type RrdSample } from "./forecast.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

/**
 * Realistic RRD month series: epoch 2020-2030, a step of 30 min to 12 h, sizes from 1 GiB to
 * 1 PiB, usage a trend plus noise plus occasional cleanups, nulls for gaps, and the odd sample
 * with garbage fields. Times are unique (an RRD has one row per step).
 */
const series: fc.Arbitrary<RrdSample[]> = fc
  .record({
    start: fc.integer({ min: 1_580_000_000, max: 1_890_000_000 }),
    step: fc.constantFrom(1800, 3600, 21600, 43200),
    n: fc.oneof(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 100, max: 400 })),
    total: fc.double({ min: 2 ** 30, max: 2 ** 50, noNaN: true }),
    startFrac: fc.double({ min: 0, max: 0.6, noNaN: true }),
    slopeFrac: fc.oneof(fc.double({ min: -0.02, max: 0.05, noNaN: true }), fc.double({ min: 0.001, max: 0.05, noNaN: true })), // share of the size per day
    noise: fc.double({ min: 0, max: 0.02, noNaN: true }),
    seed: fc.integer(),
  })
  .map(({ start, step, n, total, startFrac, slopeFrac, noise, seed }) => {
    let r = seed >>> 0;
    const rnd = () => ((r = (r * 1_103_515_245 + 12_345) >>> 0) / 2 ** 32);
    const out: RrdSample[] = [];
    let level = startFrac * total;
    for (let i = 0; i < n; i++) {
      const time = start + i * step;
      level += (slopeFrac * total * step) / DAY;
      if (rnd() < 0.002) level *= 0.5; // a cleanup
      const used = Math.min(total * 1.05, Math.max(0, level + (rnd() - 0.5) * noise * total));
      const roll = rnd();
      if (roll < 0.05) out.push({ time, used: null, total: null });
      else if (roll < 0.06) out.push({ time: String(time), used: String(used), total: String(total) });
      else if (roll < 0.065) out.push({ time, used: "x", total: -1 });
      else out.push({ time, used, total });
    }
    return out;
  });

const fields = (f: Forecast) => [f.bytesPerDay, f.at, f.used, f.total, f.full90At, f.full100At, f.daysTo90, f.daysTo100, f.spanDays];

describe("forecastStorage", () => {
  if (process.env.FC_STATS) it("generator coverage", () => { fc.statistics(series, (s) => forecastStorage(s).trend, { numRuns: 2000 }); });
  it("F1: every number in the answer is finite (no NaN or Infinity), spanDays >= 0", () => {
    fc.assert(
      fc.property(series, (s) => {
        const f = forecastStorage(s);
        for (const v of fields(f)) if (v !== null) expect(Number.isFinite(v)).toBe(true);
        expect(f.spanDays).toBeGreaterThanOrEqual(0);
        if (f.trend === "unknown") expect(f.bytesPerDay).toBeNull();
      }),
      { numRuns },
    );
  });

  it("F2: growing means a positive rate and ordered dates: at <= full90At <= full100At, 0 <= daysTo90 <= daysTo100 <= MAX_DAYS", () => {
    fc.assert(
      fc.property(series, (s) => {
        const f = forecastStorage(s);
        if (f.trend !== "growing") {
          expect(f.full90At).toBeNull();
          expect(f.full100At).toBeNull();
          return;
        }
        expect(f.bytesPerDay!).toBeGreaterThan(0);
        expect(f.daysTo90!).toBeGreaterThanOrEqual(0);
        expect(f.daysTo90!).toBeLessThanOrEqual(f.daysTo100!);
        expect(f.daysTo100!).toBeLessThanOrEqual(MAX_DAYS);
        expect(f.full90At!).toBeGreaterThanOrEqual(f.at!);
        expect(f.full90At!).toBeLessThanOrEqual(f.full100At!);
      }),
      { numRuns },
    );
  });

  it("F3: the answer does not depend on the order of the samples (unique times)", () => {
    fc.assert(
      fc.property(series, fc.integer(), (s, seed) => {
        const shuffled = [...s];
        let r = seed >>> 0;
        for (let i = shuffled.length - 1; i > 0; i--) {
          r = (r * 1_103_515_245 + 12_345) >>> 0;
          const j = r % (i + 1);
          [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
        }
        expect(forecastStorage(shuffled)).toEqual(forecastStorage(s));
      }),
      { numRuns },
    );
  });

  // F3b (was a counterexample): with two usable samples at the newest time, `at`, `used` and
  // `total` came from whichever was last in the input. Ties are now sorted on the values.
  it("F3b: the answer does not depend on sample order when two samples share the newest time", () => {
    const a = { time: 1_700_000_000, used: 1, total: 10 };
    const b = { time: 1_700_000_000, used: 2, total: 10 };
    expect(forecastStorage([a, b])).toEqual(forecastStorage([b, a]));
    const c = { time: 1_700_000_000, used: 1, total: 20 };
    expect(forecastStorage([a, c, b])).toEqual(forecastStorage([b, c, a]));
  });

  it("F4: a strictly linear fill that clears the noise floor is 'growing' with the true rate (to 1%)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 2 ** 30, max: 2 ** 50, noNaN: true }),
        fc.double({ min: 0.001, max: 0.01, noNaN: true }),
        fc.double({ min: 0, max: 0.5, noNaN: true }),
        (total, slopeFrac, startFrac) => {
          const at = 1_800_000_000;
          const s: RrdSample[] = [];
          for (let i = 0; i < 30 * 24; i++) s.push({ time: at - i * 3600, used: startFrac * total + slopeFrac * total * (30 - i / 24), total });
          const f = forecastStorage(s);
          expect(f.trend).toBe("growing");
          expect(Math.abs(f.bytesPerDay! - slopeFrac * total) / (slopeFrac * total)).toBeLessThan(0.01);
        },
      ),
      { numRuns },
    );
  });
});
