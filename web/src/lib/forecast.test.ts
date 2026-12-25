import { describe, expect, it } from "vitest";
import { aboutDays, forecastLevel, forecastSentence, fullHint, projectUsage, shortBytes, trendLabel, usageChart, type StorageForecast } from "./forecast.ts";

const GiB = 1024 ** 3;
const DAY = 86_400;

const f = (over: Partial<StorageForecast> = {}): StorageForecast => ({
  node: "proxmox",
  storage: "local-lvm",
  trend: "growing",
  bytesPerDay: 1.2 * GiB,
  at: 1000,
  used: 300 * GiB,
  total: 400 * GiB,
  full90At: null,
  full100At: null,
  daysTo90: 4,
  daysTo100: 23,
  spanDays: 19,
  checkedAt: 0,
  ...over,
});

describe("forecast wording", () => {
  it("formats rates and days", () => {
    expect(shortBytes(1.2 * GiB)).toBe("1.2 GiB");
    expect(shortBytes(16.4 * GiB)).toBe("16 GiB");
    expect(shortBytes(350 * 1024 ** 2)).toBe("350 MiB");
    expect(aboutDays(0.3)).toBe("under a day");
    expect(aboutDays(1.4)).toBe("about 1 day");
  });

  it("says when it fills up", () => {
    expect(forecastSentence(f())).toBe("Full in about 23 days at +1.2 GiB/day; 90% in 4 days");
    expect(forecastSentence(f({ daysTo90: 0, daysTo100: 1.6, bytesPerDay: 16 * GiB }))).toBe("Full in about 2 days at +16 GiB/day; already past 90%");
    expect(forecastSentence(f({ daysTo100: 0, daysTo90: 0 }))).toBe("Full, still growing at +1.2 GiB/day");
    expect(forecastSentence(f({ trend: "steady", daysTo100: null, daysTo90: null }))).toBe("Steady");
    expect(forecastSentence(f({ trend: "unknown", bytesPerDay: null }))).toBe("Not enough data");
    expect(forecastSentence(undefined)).toBe("Not enough data");
  });

  it("labels the trend", () => {
    expect(trendLabel(f())).toBe("Growing about 1.2 GiB/day");
    expect(trendLabel(f({ trend: "steady" }))).toBe("Steady");
    expect(trendLabel(f({ trend: "unknown" }))).toBe("Not enough data");
  });

  it("gives a short hint only under 60 days", () => {
    expect(fullHint(f())).toBe("full in ~23 d");
    expect(fullHint(f({ daysTo100: 0.4 }))).toBe("full in <1 d");
    expect(fullHint(f({ daysTo100: 0 }))).toBe("full now");
    expect(fullHint(f({ daysTo100: 75 }))).toBeUndefined();
    expect(fullHint(f({ trend: "steady", daysTo100: null }))).toBeUndefined();
    expect(forecastLevel(f({ daysTo100: 2 }))).toBe("crit");
    expect(forecastLevel(f({ daysTo100: 10 }))).toBe("warn");
    expect(forecastLevel(f())).toBe("normal");
  });
});

describe("projection on the usage chart", () => {
  it("runs from the anchor at the rate until full or the horizon", () => {
    const p = projectUsage(f({ bytesPerDay: 10 * GiB }), { time: 0, used: 380 * GiB, total: 400 * GiB }, 30 * DAY, 4);
    expect(p.x).toEqual([0, 0.5 * DAY, 1 * DAY, 1.5 * DAY, 2 * DAY]);
    expect(p.y.at(-1)).toBe(400 * GiB);
    const short = projectUsage(f({ bytesPerDay: 10 * GiB }), { time: 0, used: 100 * GiB, total: 400 * GiB }, 3 * DAY, 3);
    expect(short.x.at(-1)).toBe(3 * DAY);
    expect(short.y.at(-1)).toBeCloseTo(130 * GiB);
    expect(projectUsage(f({ trend: "steady" }), { time: 0, used: 1, total: 2 }, DAY).x).toEqual([]);
  });

  it("appends the projection after the newest sample and carries the total on", () => {
    const rows = [
      { time: 0, used: 370 * GiB, total: 400 * GiB },
      { time: DAY, used: 380 * GiB, total: 400 * GiB },
      { time: 2 * DAY, used: null, total: null }, // PVE's blank newest row
    ];
    const c = usageChart(rows, f({ bytesPerDay: 10 * GiB }), 0.5);
    expect(c.projected).toBe(true);
    expect(c.x[0]).toBe(0);
    expect(c.x[1]).toBe(DAY);
    expect(c.x.at(-1)).toBe(2 * DAY); // the history spans 2 days: a horizon of 1 day
    expect(c.y[0]!.slice(0, 3)).toEqual([370 * GiB, 380 * GiB, null]);
    expect(c.y[1]!.every((v) => v === 400 * GiB)).toBe(true);
    expect(c.y[2]![0]).toBeNull();
    expect(c.y[2]![1]).toBe(380 * GiB);
    expect(c.x).toHaveLength(c.y[2]!.length);

    const plain = usageChart(rows, f({ trend: "steady" }), 0.5);
    expect(plain).toEqual({ x: [0, DAY, 2 * DAY], y: [[370 * GiB, 380 * GiB, null], [400 * GiB, 400 * GiB, null]], projected: false });
    expect(usageChart(rows, f(), 0).projected).toBe(false);
  });
});

describe("shortBytes at the edge of a unit", () => {
  it("moves up instead of printing 1024 of it", () => {
    expect(shortBytes(1023.7 * 1024 ** 2)).toBe("1.0 GiB");
    expect(shortBytes(1023.6)).toBe("1.0 KiB");
  });
});
