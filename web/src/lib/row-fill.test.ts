import { describe, expect, it } from "vitest";
import { fitLimit, screenRows } from "./row-fill.ts";

describe("row fill", () => {
  it("covers the screen", () => {
    for (const row of [41, 49, 65]) for (const height of [568, 915, 1080, 2560]) expect(screenRows(height, row) * row).toBeGreaterThan(height);
  });

  it("never hides a row that was drawn, whatever the list shrinks or grows to", () => {
    for (const [before, after] of [[1000, 5], [500, 1000], [40, 39], [1000, 1001]] as const) {
      const all = fitLimit(Infinity, before, 28);
      expect(all).toBeGreaterThanOrEqual(before);
      expect(fitLimit(all, after, 28)).toBeGreaterThanOrEqual(Math.min(before, after));
    }
  });

  it("starts again from about a screen after a search with few matches", () => {
    expect(fitLimit(fitLimit(1028, 3, 28), 1000, 28)).toBe(31);
  });
});
