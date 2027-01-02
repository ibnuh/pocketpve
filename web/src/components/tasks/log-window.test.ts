import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { blocksWithin, pieces } from "./log-window.ts";

const heights = fc.array(fc.integer({ min: 18, max: 5000 }), { minLength: 1, maxLength: 60 });

describe("the blocks of a log that are in the page", () => {
  it("cover the screen wherever it is, and no block that is off it", () => {
    fc.assert(
      fc.property(heights, fc.integer({ min: -3000, max: 320_000 }), fc.integer({ min: 1, max: 4000 }), (of, from, tall) => {
        const to = from + tall;
        const [first, end] = blocksWithin(of.length, (b) => of[b]!, from, to);
        expect(end).toBeGreaterThan(first);
        let y = 0;
        of.forEach((h, b) => {
          const seen = y < to && y + h > from;
          // Never none: of a screen above or below the log, the block next to it is there.
          if (seen || end - first > 1) expect([b, b >= first && b < end]).toEqual([b, seen]);
          y += h;
        });
      }),
    );
  });

  it("and the empty space between them are as tall as the log, in order", () => {
    fc.assert(
      fc.property(heights, fc.func(fc.boolean()), (of, drawn) => {
        const list = pieces(of.length, (b) => of[b]!, drawn);
        const height = list.reduce((sum, p) => sum + ("room" in p ? p.room : of[p.block]!), 0);
        expect(height).toBe(of.reduce((a, b) => a + b, 0));
        expect(list.flatMap((p) => ("room" in p ? [] : [p.block]))).toEqual(of.flatMap((_, b) => (drawn(b) ? [b] : [])));
        const keys = list.flatMap((p) => ("room" in p ? [p.key] : []));
        expect(new Set(keys).size).toBe(keys.length);
        // Two spaces in a row would be one.
        expect(list.some((p, i) => "room" in p && i > 0 && "room" in list[i - 1]!)).toBe(false);
      }),
    );
  });
});
