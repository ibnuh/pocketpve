import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { placePart } from "../../lib/task-queries.ts";
import { classify, copyableText, newStats, takenText } from "./log-text.ts";

describe("copyableText", () => {
  it("leaves out control characters but newline and tab", () => {
    expect(copyableText(["ok\tdone", "a\x1b[31mred\x03\r\x7f\x9bz", "caf\u00e9"])).toBe("ok\tdone\na[31mredz\ncaf\u00e9");
  });
});

describe("takenText", () => {
  it("says when what was taken is only the start of the log", () => {
    expect(takenText("Downloaded", 20000, true)).toBe("Downloaded the first 20,000 lines, not the whole log");
    expect(takenText("Copied", 1, false)).toBe("Copied 1 line");
  });
});

describe("a log that comes in parts", () => {
  it("is the same, with the same errors, whichever end the parts come from", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("ok", "ERROR: x", "warning"), { minLength: 1, maxLength: 60 }), fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 20 }))), fc.nat(60), fc.nat(60), (all, steps, start, head) => {
        const lines: (string | undefined)[] = [];
        let gap = placePart(lines, undefined, { from: 0, lines: all.slice(0, start) });
        const stats = newStats(lines);
        expect(classify(stats, lines.length, gap)).toBe(true);
        const take = (from: number, to: number) => {
          gap = placePart(lines, gap, { from, lines: all.slice(from, to) });
          expect(classify(stats, lines.length, gap)).toBe(true);
          const there = all.map((_, i) => i).filter((i) => i < lines.length && !(gap && i >= gap.from && i < gap.to));
          expect(lines).toEqual(all.slice(0, lines.length).map((t, i) => (there.includes(i) ? t : undefined)));
          expect(stats.errorIndices).toEqual(there.filter((i) => all[i] === "ERROR: x"));
          expect(stats.problemIndices).toEqual(there.filter((i) => all[i] !== "ok"));
        };
        take(Math.max(lines.length, all.length - head), all.length);
        for (const [low, size] of [...steps, [true, 60] as const]) {
          if (!gap) break;
          const { from, to } = gap;
          take(low ? from : Math.max(from, to - size), low ? Math.min(to, from + size) : to);
        }
        expect(gap).toBeUndefined();
        expect(lines).toEqual(all);
      }),
    );
  });
});
