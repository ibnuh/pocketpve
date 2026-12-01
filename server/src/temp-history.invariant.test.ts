// Invariants of the temperature history rings (docs/invariants.md, rows H1-H5).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Reading } from "./sensors.ts";
import { TIERS, TIMEFRAMES, addSample, normalizeHost, query, summarize, type HostHistory, type TempSeries } from "./temp-history.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const SPAN: Record<string, number> = { hour: 3600, day: 86400, week: 7 * 86400, month: 31 * 86400, year: 366 * 86400 };

const cpu: TempSeries = { key: "cpu:coretemp-isa-0000", group: "cpu", label: "CPU" };
const nvme: TempSeries = { key: "drive:nvme-pci-0100", group: "drive", label: "NVMe" };

/** A history built the way the service builds it: samples about a minute apart, clock moving forward. */
const sampled = fc
  .record({
    start: fc.integer({ min: 1_600_000_000, max: 1_900_000_000 }),
    gaps: fc.array(fc.oneof(fc.integer({ min: 50, max: 70 }), fc.integer({ min: 70, max: 200_000 })), { maxLength: 300 }),
    // -0 is mapped to 0: JSON writes it as 0, a difference toEqual sees but no chart can.
    temps: fc.array(fc.double({ min: -30, max: 120, noNaN: true }).map((v) => v + 0), { minLength: 1, maxLength: 300 }),
  })
  .map(({ start, gaps, temps }) => {
    const h = normalizeHost(undefined);
    let t = start;
    gaps.forEach((g, i) => {
      t += g;
      const v = temps[i % temps.length]!;
      addSample(h, t, i % 3 === 0 ? [{ series: cpu, value: v }] : [{ series: cpu, value: v }, { series: nvme, value: v + 5 }]);
    });
    return { h, now: t };
  });

const rowsOk = (h: HostHistory, now: number) => {
  for (const tf of TIMEFRAMES) {
    const r = query(h, tf, now);
    const times = r.rows.map((x) => x.time!);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBe(r.step);
    for (const t of times) expect(t % r.step).toBe(0);
    expect(r.rows.length).toBeLessThanOrEqual(SPAN[tf]! / r.step + 2);
    for (const row of r.rows) for (const [k, v] of Object.entries(row)) {
      expect(Number.isFinite(v)).toBe(true);
      if (k.endsWith(":max")) expect(v).toBeGreaterThanOrEqual(row[k.slice(0, -4)]! - 0.05);
    }
  }
};

describe("temperature history", () => {
  it("H1: rows are aligned, one step apart, bounded by span/step + 2, finite, and peak >= average", () => {
    fc.assert(fc.property(sampled, ({ h, now }) => rowsOk(h, now)), { numRuns: process.env.FC_RUNS ? numRuns : 30 });
  }, 120_000);

  it("H2: every ring stays within its size", () => {
    fc.assert(
      fc.property(sampled, ({ h }) => {
        TIERS.forEach(({ keep }, i) => expect(h.rings[i]!.rows.length).toBeLessThanOrEqual(keep));
      }),
      { numRuns },
    );
  });

  it("H3: a saved history loads back equal (JSON round trip through normalizeHost)", () => {
    fc.assert(
      fc.property(sampled, ({ h, now }) => {
        const back = normalizeHost(JSON.parse(JSON.stringify(h)));
        // Compared as the JSON the API sends: -0 and 0 are the same there.
        const json = (x: unknown) => JSON.parse(JSON.stringify(x));
        for (const tf of TIMEFRAMES) expect(json(query(back, tf, now))).toEqual(json(query(h, tf, now)));
      }),
      { numRuns: process.env.FC_RUNS ? numRuns : 30 },
    );
  }, 120_000);

  // H4: a bucket stamped in the future (the clock was ahead once, then corrected: a dead RTC
  // battery fixed by NTP, a VM restored from a snapshot) is kept, and query() fills every step
  // between now and it. Shrunk: one minute row a year ahead -> 525 601 rows for "hour"
  // instead of <= 62. Reachable from a clock step, not from user input; costs CPU and memory
  // on every chart read until the row ages out of the ring.
  it("H4: query() returns at most span/step + 2 rows, even after a clock step back (was a counterexample)", () => {
    const h = normalizeHost(undefined);
    const now = 1_800_000_000;
    addSample(h, now + 365 * 86400, [{ series: cpu, value: 50 }]); // clock was a year ahead
    addSample(h, now, [{ series: cpu, value: 50 }]); // corrected
    expect(query(h, "hour", now).rows.length).toBeLessThanOrEqual(3600 / 60 + 2);
  });

  it("H4: history recorded before a clock that starts behind survives once the clock is corrected", () => {
    const real = 1_800_000_000;
    const h = normalizeHost(undefined);
    for (let t = real - 3000; t <= real; t += 60) addSample(h, t, [{ series: cpu, value: 50 }]);
    // Restart with the clock a year behind (no RTC before NTP), one sample, then NTP fixes it.
    const loaded = normalizeHost(JSON.parse(JSON.stringify(h)));
    addSample(loaded, real - 365 * 86400, [{ series: cpu, value: 40 }]);
    expect(query(loaded, "hour", real - 365 * 86400).since).toBeLessThanOrEqual(real - 365 * 86400);
    addSample(loaded, real + 60, [{ series: cpu, value: 50 }]);
    const rows = query(loaded, "hour", real + 60).rows.filter((r) => r[cpu.key] !== undefined);
    expect(rows.length).toBeGreaterThanOrEqual(50);
  });

  it("H4: since is never after now", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1_000_000_000, max: 2_000_000_000 }), fc.integer({ min: -400 * 86400, max: 400 * 86400 }), (at, skew) => {
        const h = normalizeHost(undefined);
        addSample(h, at, [{ series: cpu, value: 50 }]);
        for (const tf of TIMEFRAMES) {
          const since = query(h, tf, at + skew).since;
          expect(since === null || since <= at + skew).toBe(true);
        }
      }),
      { numRuns },
    );
  });

  it("H5: summarize() gives unique series keys and unique labels, at most 16, values in (-40, 200)", () => {
    const reading: fc.Arbitrary<Reading> = fc.record({
      chip: fc.constantFrom("coretemp-isa-0000", "coretemp-isa-0001", "k10temp-pci-00c3", "nvme-pci-0100", "nvme-pci-0200", "drivetemp-scsi-0-0", "nct6775-isa-0290", "amdgpu-pci-0300", "jc42-i2c-0-18", "acpitz-acpi-0", "r8169_0_100:00"),
      label: fc.constantFrom("Package id 0", "Core 0", "Core 1", "Tctl", "Composite", "Sensor 1", "temp1", "edge", "SYSTIN"),
      temp: fc.oneof(fc.double({ min: -50, max: 250, noNaN: true }), fc.constant(Number.NaN)),
      high: fc.option(fc.double({ min: -1, max: 70000, noNaN: true }), { nil: undefined }),
      crit: fc.option(fc.double({ min: -1, max: 70000, noNaN: true }), { nil: undefined }),
    }) as fc.Arbitrary<Reading>;
    fc.assert(
      fc.property(fc.array(reading, { maxLength: 30 }), (rs) => {
        const out = summarize(rs);
        expect(out.length).toBeLessThanOrEqual(16);
        expect(new Set(out.map((o) => o.series.key)).size).toBe(out.length);
        expect(new Set(out.map((o) => o.series.label)).size).toBe(out.length);
        for (const o of out) {
          expect(o.value).toBeGreaterThan(-40);
          expect(o.value).toBeLessThan(200);
          for (const l of [o.series.high, o.series.crit]) if (l !== undefined) expect(l > 0 && l < 200).toBe(true);
        }
      }),
      { numRuns },
    );
  });
});
