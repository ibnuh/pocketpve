// Property test for RRD downsampling.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { downsample } from "./node-queries.ts";
import type { RrdRow } from "./node-queries.ts";

const KEYS = ["cpu", "mem", "netin"] as const;
/** A metric value, or one of the ways PVE leaves a gap: key absent, null, undefined. */
const cell = fc.oneof(
  { weight: 3, arbitrary: fc.double({ min: 1, max: 1000, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom<"absent" | null | undefined>("absent", null, undefined) },
);
const rows = fc.array(fc.tuple(cell, cell, cell), { minLength: 1, maxLength: 60 }).map((cells) =>
  cells.map((cs, i) => {
    const row: RrdRow = { time: 1000 + i * 60 };
    cs.forEach((v, k) => {
      if (v !== "absent") row[KEYS[k]!] = v;
    });
    return row;
  }),
);

describe("downsample (property)", () => {
  // node-queries.test.ts "keeps gaps: a metric missing in the whole bucket stays missing, partial
  // buckets average what exists"; parse.test.ts "averages buckets without zero-filling gaps".
  it("never invents a value: every output metric lies within the bucket's real readings, and an empty bucket stays empty", () => {
    fc.assert(
      fc.property(rows, fc.integer({ min: 1, max: 20 }), (input, max) => {
        const out = downsample(input, max);
        const size = input.length <= max ? 1 : Math.ceil(input.length / max);
        expect(out.length).toBe(Math.ceil(input.length / size));
        out.forEach((point, b) => {
          const bucket = input.slice(b * size, b * size + size);
          for (const k of KEYS) {
            const real = bucket.map((r) => r[k]).filter((v): v is number => typeof v === "number");
            if (real.length === 0) expect(typeof point[k] === "number").toBe(false);
            else {
              expect(point[k]).toBeGreaterThanOrEqual(Math.min(...real) - 1e-9);
              expect(point[k]).toBeLessThanOrEqual(Math.max(...real) + 1e-9);
            }
          }
        });
      }),
    );
  });
});
