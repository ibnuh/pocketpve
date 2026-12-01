// Property test for the storage forecast reading PVE's RRD rows.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY, forecastStorage } from "./forecast.ts";

const GiB = 1024 ** 3;

/** Hourly-ish samples over up to 30 days: a total, a starting use and a daily growth. */
const series = fc
  .record({
    days: fc.integer({ min: 0, max: 30 }),
    perDay: fc.integer({ min: 1, max: 6 }),
    total: fc.integer({ min: 100, max: 4000 }),
    startPct: fc.double({ min: 0.05, max: 0.6, noNaN: true }),
    growthPct: fc.double({ min: -0.01, max: 0.03, noNaN: true }),
    noise: fc.array(fc.double({ min: -0.002, max: 0.002, noNaN: true }), { minLength: 1, maxLength: 7 }),
  })
  .map(({ days, perDay, total, startPct, growthPct, noise }) => {
    const end = 1_800_000_000;
    const n = days * perDay + 1;
    return Array.from({ length: n }, (_, i) => {
      const age = (n - 1 - i) / perDay;
      const pct = Math.min(0.99, Math.max(0, startPct + (days - age) * growthPct + noise[i % noise.length]!));
      return { time: Math.round(end - age * DAY), used: Math.round(pct * total * GiB), total: total * GiB };
    });
  });

describe("forecastStorage (property)", () => {
  // forecast.test.ts "reads numbers sent as strings": PVE sends some RRD numbers as strings.
  it("gives the same forecast whether PVE sends the numbers as numbers or as strings", () => {
    fc.assert(
      fc.property(series, fc.constantFrom("time", "used", "total", "all"), (rows, which) => {
        const str = rows.map((r) =>
          which === "all" ? { time: String(r.time), used: String(r.used), total: String(r.total) } : { ...r, [which]: String(r[which]) },
        );
        expect(forecastStorage(str)).toEqual(forecastStorage(rows));
      }),
    );
  });
});
