// Invariants of the web formatting and chart helpers (docs/invariants.md, rows V1-V6).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { binaryTicks, formatBytes, formatPercent, rate } from "./format.ts";
import { parseUpid } from "./tasks.ts";

// Vitest exposes the environment on import.meta.env.
const numRuns = Number(import.meta.env.FC_RUNS) || 100;
const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

describe("formatBytes", () => {
  it("V1: always '<number> <unit>', the number below 1024 unless the unit is PiB, never NaN", () => {
    fc.assert(
      fc.property(fc.oneof(fc.double({ min: -(2 ** 60), max: 2 ** 60, noNaN: true }), fc.integer({ min: 0, max: 2 ** 40 }).map((k) => k * 1024 - 1)), (n) => {
        const out = formatBytes(n);
        const m = /^(-?\d+(?:\.\d+)?) (B|KiB|MiB|GiB|TiB|PiB)$/.exec(out);
        expect(m).not.toBeNull();
        if (m![2] !== "PiB") expect(Math.abs(Number(m![1]))).toBeLessThan(1024);
      }),
      { numRuns },
    );
    for (const bad of [Number.NaN, Infinity, -Infinity, null, undefined]) expect(formatBytes(bad)).toBe("–");
  });
  // V1b: the decimals are chosen after rounding, so 99.96 KiB prints "100 KiB", not "100.0 KiB".
  it("V1b: formatBytes shows at most three significant digits above bytes", () => {
    expect(formatBytes(102_359)).toBe("100 KiB"); // 99.96 KiB, the shrunk counterexample
    expect(formatBytes(10_235)).toBe("10.0 KiB"); // 9.995 KiB
    // Decimals only while they are within three significant digits (1000-1023 print whole).
    fc.assert(
      fc.property(fc.double({ min: 1024, max: 2 ** 50, noNaN: true }), (n) => {
        const [whole, frac = ""] = formatBytes(n).split(" ")[0]!.split(".");
        expect(whole!.replace(/^0+/, "").length + frac.length).toBeLessThanOrEqual(Math.max(3, whole!.length));
      }),
      { numRuns },
    );
  });
  it("V2: formatBytes is monotone: a larger size never reads smaller (same sign, compared in bytes)", () => {
    const value = (s: string) => {
      const [n, u] = s.split(" ");
      return Number(n) * 1024 ** UNITS.indexOf(u!);
    };
    fc.assert(
      fc.property(fc.double({ min: 0, max: 2 ** 55, noNaN: true }), fc.double({ min: 0, max: 2 ** 55, noNaN: true }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(value(formatBytes(hi))).toBeGreaterThanOrEqual(value(formatBytes(lo)));
      }),
      { numRuns },
    );
  });
  it("V3: formatPercent never prints NaN or a negative percentage", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: false }), (f) => {
        const out = formatPercent(f);
        expect(out.includes("NaN")).toBe(false);
        expect(out.startsWith("-")).toBe(false);
      }),
      { numRuns },
    );
  });
});

describe("binaryTicks", () => {
  it("V4: step is a power of two, max is a multiple of step that covers the data, and the ticks fit", () => {
    fc.assert(
      fc.property(fc.oneof(fc.double({ min: 0, max: 2 ** 60, noNaN: false }), fc.integer({ min: 1, max: 60 }).map((k) => 2 ** k), fc.constant(-1)), fc.integer({ min: 1, max: 12 }), (max, maxTicks) => {
        const { step, max: top } = binaryTicks(max, maxTicks);
        expect(Number.isInteger(Math.log2(step))).toBe(true);
        expect(step).toBeGreaterThanOrEqual(1);
        expect(top % step).toBe(0);
        if (Number.isFinite(max) && max > 0) expect(top).toBeGreaterThanOrEqual(max);
        expect(top / step).toBeLessThanOrEqual(maxTicks);
        expect(top / step).toBeGreaterThanOrEqual(1);
      }),
      { numRuns },
    );
  });
});

describe("rate", () => {
  it("V5: a counter rate is undefined or finite and >= 0", () => {
    const sample = fc.record({ t: fc.integer({ min: 0, max: 2 ** 45 }), value: fc.option(fc.double({ min: 0, max: 2 ** 60, noNaN: false }), { nil: undefined }) });
    fc.assert(
      fc.property(sample, sample, (a, b) => {
        const r = rate(a, b);
        if (r !== undefined) {
          expect(Number.isFinite(r)).toBe(true);
          expect(r).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns },
    );
  });
});

describe("parseUpid", () => {
  it("V6: parseUpid inverts the UPID format PVE writes (hex fields, token users included)", () => {
    const word = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/);
    fc.assert(
      fc.property(
        fc.record({
          node: word,
          pid: fc.integer({ min: 0, max: 0xffffffff }),
          pstart: fc.integer({ min: 0, max: 0xffffffff }),
          starttime: fc.integer({ min: 0, max: 0xffffffff }),
          type: word,
          id: fc.oneof(fc.constant(""), word),
          user: fc.tuple(word, word, fc.option(word, { nil: undefined })).map(([u, r, t]) => `${u}@${r}${t ? `!${t}` : ""}`),
        }),
        (u) => {
          const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
          const upid = `UPID:${u.node}:${hex(u.pid)}:${hex(u.pstart)}:${hex(u.starttime)}:${u.type}:${u.id}:${u.user}:`;
          expect(parseUpid(upid)).toEqual(u);
        },
      ),
      { numRuns },
    );
  });
});
