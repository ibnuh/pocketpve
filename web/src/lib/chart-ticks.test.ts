import { describe, expect, it } from "vitest";
import { isolatedPoints, niceTicks } from "./chart-ticks.ts";

describe("niceTicks", () => {
  it("puts a tick at or above the peak", () => {
    expect(niceTicks(0, 0.36)).toEqual({ ticks: [0, 0.2, 0.4], max: 0.4 });
    expect(niceTicks(0, 7.17)).toEqual({ ticks: [0, 2.5, 5, 7.5], max: 7.5 });
    for (const peak of [0.004, 0.11, 0.99, 1.83, 9.97, 42, 1234]) {
      const { ticks, max } = niceTicks(0, peak);
      expect(max).toBeGreaterThanOrEqual(peak);
      expect(ticks.at(-1)).toBe(max);
      expect(ticks.length).toBeLessThanOrEqual(4);
    }
  });

  it("starts at the given floor", () => {
    expect(niceTicks(40, 59.7)).toEqual({ ticks: [40, 50, 60], max: 60 });
  });

  it("keeps an exact peak on the top tick", () => {
    expect(niceTicks(0, 0.3).max).toBe(0.3);
  });

  it("gives a flat zero series a readable axis", () => {
    expect(niceTicks(0, 0).max).toBe(1);
    expect(niceTicks(0, -Infinity).max).toBe(1);
  });
});

describe("isolatedPoints", () => {
  it("finds samples no line would reach", () => {
    expect(isolatedPoints([null, 3, null, 4, 5, null, 0])).toEqual([1, 6]);
    expect(isolatedPoints([7])).toEqual([0]);
    expect(isolatedPoints([1, 2, 3])).toEqual([]);
    expect(isolatedPoints([])).toEqual([]);
  });
});
