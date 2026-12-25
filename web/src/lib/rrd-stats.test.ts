import { describe, expect, it } from "vitest";
import { column, downsample } from "./node-queries.ts";
import type { RrdRow } from "./node-queries.ts";
import { needsMaxRows, PERIOD_S, seriesStats, transferred } from "./rrd-stats.ts";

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

describe("transferred", () => {
  /** `n` rows a minute apart, the newest last. */
  const net = (n: number, rate: (i: number) => number | undefined = () => 10): RrdRow[] => Array.from({ length: n }, (_, i) => ({ time: 60 * i, netin: rate(i) }));
  const hour = (r: RrdRow[]) => transferred(r, "netin", PERIOD_S.hour);

  it("adds each row's rate over one step", () => {
    expect(hour(net(60))).toEqual({ bytes: 36_000, partial: false });
    expect(hour(net(60).reverse())).toEqual({ bytes: 36_000, partial: false });
  });

  it("uses the raw rows: nothing is averaged first", () => {
    expect(hour(net(60, (i) => (i === 7 ? 1000 : 0)))).toEqual({ bytes: 60_000, partial: false });
  });

  it("leaves a missing row out instead of filling it", () => {
    expect(hour(net(60).filter((_, i) => i !== 30))).toEqual({ bytes: 35_400, partial: false });
    expect(hour(net(60, (i) => (i === 30 ? undefined : 10)))).toEqual({ bytes: 35_400, partial: false });
  });

  it("says when a noticeable part of the period has no samples", () => {
    // A guest stopped for the second half, then a young guest with ten minutes of rows.
    expect(hour(net(60, (i) => (i < 30 ? 10 : undefined)))).toEqual({ bytes: 18_000, partial: true });
    expect(hour(net(10))).toEqual({ bytes: 6000, partial: true });
  });

  it("counts only what falls inside the period", () => {
    expect(hour(net(70))).toEqual({ bytes: 36_000, partial: false });
  });

  it("is nothing, not 0, where it cannot be told", () => {
    expect(hour([])).toBeNull();
    expect(hour(net(1))).toBeNull();
    expect(hour(net(60, () => undefined))).toBeNull();
    expect(hour(net(60, () => 0))).toEqual({ bytes: 0, partial: false });
  });
});
