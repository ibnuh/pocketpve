// Invariants of the storage usage chart and its projection (docs/invariants.md, rows U1-U3).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { forecastLevel, projectUsage, usageChart, type StorageForecast } from "./forecast.ts";

const numRuns = Number(import.meta.env.FC_RUNS) || 100;

const growing = (bytesPerDay: number, daysTo100 = 10): StorageForecast =>
  ({ trend: "growing", bytesPerDay, daysTo100, daysTo90: daysTo100 * 0.9, full90At: null, full100At: null, at: null, used: null, total: null, spanDays: 20 }) as unknown as StorageForecast;

const anchorArb = fc
  .record({ time: fc.integer({ min: 1_600_000_000, max: 1_900_000_000 }), total: fc.double({ min: 2 ** 30, max: 2 ** 50, noNaN: true }), frac: fc.double({ min: 0, max: 1, noNaN: true }) })
  .map(({ time, total, frac }) => ({ time, total, used: total * frac }));

describe("projectUsage", () => {
  it("U1: the projection starts at the anchor, never decreases, never exceeds the size, and x never goes back", () => {
    fc.assert(
      fc.property(anchorArb, fc.double({ min: 1, max: 2 ** 45, noNaN: true }), fc.integer({ min: 1, max: 400 * 86_400 }), (anchor, perDay, horizon) => {
        const p = projectUsage(growing(perDay), anchor, horizon);
        expect(p.x.length).toBe(p.y.length);
        if (!p.x.length) return;
        expect(p.x[0]).toBe(anchor.time);
        expect(p.y[0]).toBeCloseTo(anchor.used, 0);
        for (let i = 1; i < p.x.length; i++) {
          expect(p.x[i]!).toBeGreaterThanOrEqual(p.x[i - 1]!);
          expect(p.y[i]!).toBeGreaterThanOrEqual(p.y[i - 1]!);
        }
        for (const y of p.y) expect(y).toBeLessThanOrEqual(anchor.total);
        expect(p.x.at(-1)! - anchor.time).toBeLessThanOrEqual(horizon + 1);
      }),
      { numRuns },
    );
  });

  // U1b: x is whole seconds, so a projection that ends within 12 s of the anchor (a storage
  // seconds from full) drops the points that would repeat a second, keeping the endpoint.
  it("U1b: projection x values are strictly increasing and still end at the full value", () => {
    const p = projectUsage(growing(86_400), { time: 1_700_000_000, used: 1e9 - 1, total: 1e9 }, 86_400);
    expect(p.x).toEqual([1_700_000_000, 1_700_000_001]);
    expect(p.y.at(-1)).toBe(1e9);
    fc.assert(
      fc.property(anchorArb, fc.double({ min: 1, max: 2 ** 45, noNaN: true }), fc.integer({ min: 1, max: 30 }), (anchor, perDay, horizon) => {
        const q = projectUsage(growing(perDay), anchor, horizon);
        for (let i = 1; i < q.x.length; i++) expect(q.x[i]!).toBeGreaterThan(q.x[i - 1]!);
        if (q.x.length > 1) expect(q.y.at(-1)).toBeCloseTo(Math.min(anchor.total, anchor.used + (perDay / 86_400) * horizon), 0);
      }),
      { numRuns },
    );
  });
});

describe("usageChart", () => {
  const rows = fc
    .record({ start: fc.integer({ min: 1_600_000_000, max: 1_800_000_000 }), step: fc.constantFrom(3600, 43200), n: fc.integer({ min: 0, max: 60 }), blanks: fc.nat(3), total: fc.constant(1e12) })
    .map(({ start, step, n, blanks, total }) =>
      Array.from({ length: n }, (_, i) => ({ time: start + i * step, used: i >= n - blanks ? null : total * (0.3 + i / 200), total: i >= n - blanks ? null : total })),
    );
  it("U2: every series has one value per x, x ascending, history kept unchanged before the projection", () => {
    fc.assert(
      fc.property(rows, fc.double({ min: 1e6, max: 1e11, noNaN: true }), fc.constantFrom(0, 0.25, 0.5), (r, perDay, share) => {
        const c = usageChart(r, growing(perDay), share);
        for (const s of c.y) expect(s.length).toBe(c.x.length);
        for (let i = 1; i < c.x.length; i++) expect(c.x[i]!).toBeGreaterThanOrEqual(c.x[i - 1]!);
        const kept = c.projected ? c.x.filter((x) => x <= (r.filter((q) => q.used !== null).at(-1)?.time ?? -1)).length : r.length;
        for (let i = 0; i < kept; i++) {
          expect(c.x[i]).toBe(r[i]!.time);
          expect(c.y[0]![i]).toBe(r[i]!.used ?? null);
        }
      }),
      { numRuns },
    );
  });
  it("U3: forecastLevel is monotone: sooner full is never less urgent", () => {
    const rank = { normal: 0, warn: 1, crit: 2 } as const;
    const lvl = (d: number) => rank[forecastLevel({ trend: "growing", daysTo100: d, bytesPerDay: 1 })];
    fc.assert(
      fc.property(fc.double({ min: -10, max: 400, noNaN: true }), fc.double({ min: -10, max: 400, noNaN: true }), (a, b) => {
        const [soon, late] = a <= b ? [a, b] : [b, a];
        expect(lvl(soon)).toBeGreaterThanOrEqual(lvl(late));
      }),
      { numRuns },
    );
  });
});
