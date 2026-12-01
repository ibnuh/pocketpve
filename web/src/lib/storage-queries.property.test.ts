// Property test for reading PVE's loosely typed numbers.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toNum } from "./storage-queries.ts";

describe("toNum (property)", () => {
  // storage-queries.ts: "PVE sends some numbers as strings ("1793501047", "5425") or as "N/A"".
  it("reads a finite number the same as a number or as its string, padded or not", () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true })), fc.constantFrom("", " ", "\t"), (n, pad) => {
        expect(toNum(n)).toBe(n);
        expect(toNum(`${pad}${String(n)}${pad}`)).toBe(Object.is(n, -0) ? 0 : n);
      }),
    );
  });

  it("answers a finite number or undefined for anything at all, never NaN or Infinity", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("N/A", "", " ", "Infinity", "-Infinity", "1e400", "NaN", "0x", "--1", Number.NaN, Number.POSITIVE_INFINITY, null, undefined, true, false),
          fc.string({ maxLength: 8 }),
          fc.anything({ maxDepth: 1 }),
        ),
        (v) => {
          const n = toNum(v);
          if (n !== undefined) expect(Number.isFinite(n)).toBe(true);
        },
      ),
    );
  });
});
