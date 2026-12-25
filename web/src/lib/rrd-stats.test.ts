import { describe, expect, it } from "vitest";
import { column, downsample } from "./node-queries.ts";
import type { RrdRow } from "./node-queries.ts";
import { needsMaxRows, seriesStats } from "./rrd-stats.ts";

const rows = (values: (number | undefined)[]): RrdRow[] => values.map((v, i) => ({ time: 60 * i, cpu: v }));
const top = (xs: (number | null)[]) => Math.max(...xs.filter((v) => v !== null));

describe("seriesStats", () => {
  it("keeps a one-minute spike that downsampling averages away", () => {
    const day = rows(Array.from({ length: 1440 }, (_, i) => (i === 700 ? 0.9 : 0.1)));
    // What the header showed before: the largest plotted point.
    expect(top(column(downsample(day, 300), "cpu"))).toBeCloseTo(0.26);
    expect(seriesStats(day, ["cpu"]).peaks).toEqual([0.9]);
  });

  it("averages the raw rows, not the buckets", () => {
    expect(seriesStats(rows([1, undefined, undefined, 4, 4, 4]), ["cpu"]).averages).toEqual([3.25]);
  });

  it("takes the higher of the MAX rows and the raw rows", () => {
    const max = rows([0.2, 0.8, 0.1]);
    expect(seriesStats(rows([0.1, 0.3, 0.5]), ["cpu"], max).peaks).toEqual([0.8]);
    expect(seriesStats(rows([0.95, 0.3, 0.5]), ["cpu"], max).peaks).toEqual([0.95]);
  });

  it("leaves out MAX rows from before the period", () => {
    const max = [{ time: -60, cpu: 9 }, ...rows([1, 2])];
    expect(seriesStats(rows([1, 1]), ["cpu"], max).peaks).toEqual([2]);
  });

  it("treats a missing field as a gap, not 0", () => {
    const out = seriesStats([{ time: 0 }, { time: 60, cpu: 2 }, { time: 120, mem: 5 }], ["cpu", "mem", "disk"]);
    expect(out).toEqual({ averages: [2, 5, null], peaks: [2, 5, null] });
    // A series with no plotted value gets no peak from the MAX rows alone.
    expect(seriesStats([{ time: 0 }], ["cpu"], rows([1])).peaks).toEqual([null]);
  });
});

describe("needsMaxRows", () => {
  it("asks for MAX only where rows are long", () => {
    expect((["hour", "day", "week", "month", "year"] as const).filter(needsMaxRows)).toEqual(["week", "month", "year"]);
  });
});
