import { describe, expect, it } from "vitest";
import {
  DASH,
  binaryTicks,
  formatTimeLeft,
  formatBytes,
  formatBytesTick,
  formatBytesPair,
  formatDuration,
  formatPercent,
  formatRate,
  formatAge,
  formatRelative,
  formatTemp,
  formatUptime,
  rate,
  ratio,
  shortPveVersion,
} from "./format.ts";

describe("formatBytes", () => {
  it("scales with binary units and three significant digits", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KiB");
    expect(formatBytes(10 * 1024 ** 2)).toBe("10.0 MiB");
    expect(formatBytes(123.4 * 1024 ** 3)).toBe("123 GiB");
    expect(formatBytes(2 * 1024 ** 4)).toBe("2.00 TiB");
  });
  it("never prints 1024 of a unit", () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe("1.00 MiB");
  });
  it("supports short units", () => {
    expect(formatBytes(1536, { short: true })).toBe("1.50K");
  });
  it("tolerates missing input", () => {
    expect(formatBytes(undefined)).toBe(DASH);
    expect(formatBytes(null)).toBe(DASH);
    expect(formatBytes(Number.NaN)).toBe(DASH);
  });
});

describe("formatBytesPair", () => {
  it("shares the unit of the total", () => {
    expect(formatBytesPair(512 * 1024 ** 2, 2 * 1024 ** 3)).toBe("0.5 / 2.0 GiB");
    expect(formatBytesPair(0, 2 * 1024 ** 3)).toBe("0.0 / 2.0 GiB");
    expect(formatBytesPair(300 * 1024 ** 3, 500 * 1024 ** 3)).toBe("300 / 500 GiB");
  });
  it("handles a missing total or used", () => {
    expect(formatBytesPair(undefined, undefined)).toBe(DASH);
    expect(formatBytesPair(1024, 0)).toBe("1.00 KiB");
    expect(formatBytesPair(undefined, 1024 ** 3)).toBe(`${DASH} / 1.0 GiB`);
  });
});

describe("formatPercent and ratio", () => {
  it("formats fractions", () => {
    expect(formatPercent(0.042)).toBe("4.2%");
    expect(formatPercent(0.931)).toBe("93%");
    expect(formatPercent(0)).toBe("0.0%");
    expect(formatPercent(0.5, 2)).toBe("50.00%");
    expect(formatPercent(-0.1)).toBe("0.0%");
    expect(formatPercent(undefined)).toBe(DASH);
  });
  it("computes a clamped ratio", () => {
    expect(ratio(1, 4)).toBe(0.25);
    expect(ratio(5, 4)).toBe(1);
    expect(ratio(1, 0)).toBeUndefined();
    expect(ratio(undefined, 4)).toBeUndefined();
  });
});

describe("formatUptime", () => {
  it("picks the two most significant units", () => {
    expect(formatUptime(42)).toBe("42s");
    expect(formatUptime(250)).toBe("4m 10s");
    expect(formatUptime(3 * 3600 + 12 * 60)).toBe("3h 12m");
    expect(formatUptime(12 * 86400 + 4 * 3600 + 5)).toBe("12d 4h");
  });
  it("has a compact single-unit form", () => {
    expect(formatUptime(12 * 86400 + 4 * 3600, true)).toBe("12d");
    expect(formatUptime(3 * 3600 + 12 * 60, true)).toBe("3h");
    expect(formatUptime(250, true)).toBe("4m");
    expect(formatUptime(42, true)).toBe("42s");
  });
  it("renders a dash for stopped guests", () => {
    expect(formatUptime(0)).toBe(DASH);
    expect(formatUptime(undefined)).toBe(DASH);
  });
  it("formats short durations", () => {
    expect(formatDuration(0)).toBe("<1s");
    expect(formatDuration(72)).toBe("1m 12s");
    expect(formatDuration(-3)).toBe(DASH);
  });
});

describe("formatAge", () => {
  const now = 1_800_000_000_000;
  it("moves in 10 s steps for the first minute, then like formatRelative", () => {
    expect(formatAge(now, now)).toBe("just now");
    expect(formatAge(now - 9_999, now)).toBe("just now");
    expect(formatAge(now - 10_000, now)).toBe("10 s ago");
    expect(formatAge(now - 19_000, now)).toBe("10 s ago");
    expect(formatAge(now - 59_000, now)).toBe("50 s ago");
    expect(formatAge(now - 60_000, now)).toBe("1 min ago");
    expect(formatAge(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(formatAge(now - 3 * 3_600_000, now)).toBe("3 h ago");
  });
  it("reads data newer than the clock as just now, missing data as a dash", () => {
    expect(formatAge(now + 4000, now)).toBe("just now");
    expect(formatAge(undefined, now)).toBe(DASH);
    expect(formatAge(0, now)).toBe(DASH);
  });
});

describe("formatRelative", () => {
  const now = 1_800_000_000_000;
  it("describes the age", () => {
    expect(formatRelative(now - 1000, now)).toBe("just now");
    expect(formatRelative(now - 12_000, now)).toBe("12 s ago");
    expect(formatRelative(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(formatRelative(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(formatRelative(now - 2 * 86_400_000, now)).toBe("2 d ago");
  });
  it("tolerates missing input", () => {
    expect(formatRelative(0, now)).toBe(DASH);
    expect(formatRelative(undefined, now)).toBe(DASH);
  });
});

describe("rate", () => {
  it("derives a per-second rate from cumulative counters", () => {
    expect(rate({ t: 0, value: 1000 }, { t: 5000, value: 6000 })).toBe(1000);
    expect(formatRate(rate({ t: 0, value: 0 }, { t: 2000, value: 4 * 1024 ** 2 }))).toBe("2.00 MiB/s");
  });
  it("is undefined when unknowable", () => {
    expect(rate(undefined, { t: 1, value: 1 })).toBeUndefined();
    expect(rate({ t: 0, value: 10 }, { t: 0, value: 20 })).toBeUndefined();
    expect(rate({ t: 0, value: 10 }, { t: 1000, value: 5 })).toBeUndefined(); // counter reset
    expect(rate({ t: 0, value: undefined }, { t: 1000, value: 5 })).toBeUndefined();
    expect(formatRate(undefined)).toBe(DASH);
  });
});

describe("misc", () => {
  it("formats temperature and versions", () => {
    expect(formatTemp(54.6)).toBe("55°C");
    expect(formatTemp(undefined)).toBe(DASH);
    expect(shortPveVersion("pve-manager/9.2.1/7ab3c4d5e6f")).toBe("9.2.1");
    expect(shortPveVersion(undefined)).toBe(DASH);
  });
});

describe("binaryTicks", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  it("uses a power-of-two step and rounds the top up to it", () => {
    expect(binaryTicks(3.2 * GiB, 4)).toEqual({ step: GiB, max: 4 * GiB });
    expect(binaryTicks(5 * GiB, 4)).toEqual({ step: 2 * GiB, max: 6 * GiB });
    expect(binaryTicks(4 * GiB, 4)).toEqual({ step: GiB, max: 4 * GiB });
    expect(binaryTicks(700 * MiB, 3)).toEqual({ step: 256 * MiB, max: 768 * MiB });
    expect(binaryTicks(3000, 4)).toEqual({ step: 1024, max: 3072 });
  });
  it("keeps every tick a multiple of a power of two", () => {
    for (const max of [1, 7, 1000, 123456, 9.9 * GiB, 1.3e12]) {
      for (const n of [2, 3, 4, 5]) {
        const t = binaryTicks(max, n);
        expect(Math.log2(t.step) % 1).toBe(0);
        expect(t.max).toBeGreaterThanOrEqual(max);
        expect(t.max / t.step).toBeLessThanOrEqual(n);
      }
    }
  });
  it("gives an empty series a readable axis", () => {
    expect(binaryTicks(0, 4)).toEqual({ step: 256, max: 1024 });
  });
});

describe("formatBytesTick", () => {
  it("drops trailing zeros", () => {
    expect(formatBytesTick(1024 ** 3)).toBe("1 GiB");
    expect(formatBytesTick(1.5 * 1024 ** 3)).toBe("1.5 GiB");
    expect(formatBytesTick(1.25 * 1024 ** 3)).toBe("1.25 GiB");
    expect(formatBytesTick(768 * 1024 ** 2)).toBe("768 MiB");
    expect(formatBytesTick(10 * 1024 ** 2)).toBe("10 MiB");
    expect(formatBytesTick(0)).toBe("0 B");
  });
});

describe("formatTimeLeft", () => {
  it("rounds up to whole minutes and drops zero parts", () => {
    const now = 1_000_000_000_000;
    expect(formatTimeLeft(now + 20_000, now)).toBe("under 1 min");
    expect(formatTimeLeft(now + 41.5 * 60_000, now)).toBe("42 min");
    expect(formatTimeLeft(now + 8 * 3600_000, now)).toBe("8 h");
    expect(formatTimeLeft(now + (7 * 60 + 12) * 60_000, now)).toBe("7 h 12 min");
    expect(formatTimeLeft(now + 7 * 24 * 3600_000 - 3600_000, now)).toBe("6 d 23 h");
    expect(formatTimeLeft(undefined, now)).toBe(DASH);
  });
});
