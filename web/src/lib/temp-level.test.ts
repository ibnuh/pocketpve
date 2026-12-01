import { describe, expect, it } from "vitest";
import type { SensorReading } from "./pve-types.ts";
import { tempLevel } from "./temp-level.ts";

const r = (temp: number, high?: number, crit?: number) => ({ chip: "coretemp-isa-0000", label: "Package id 0", temp, high, crit }) as SensorReading;

describe("tempLevel", () => {
  it("uses the chip's high and crit", () => {
    expect(tempLevel(r(79, 80, 100))).toBe("normal");
    expect(tempLevel(r(80, 80, 100))).toBe("warn");
    expect(tempLevel(r(100, 80, 100))).toBe("crit");
  });
  it("is critical at high when there is no crit above it", () => {
    expect(tempLevel(r(80, 80))).toBe("crit");
    expect(tempLevel(r(80, 80, 70))).toBe("crit");
  });
  it("warns 10 °C below crit when there is no high", () => {
    expect(tempLevel(r(89, undefined, 100))).toBe("normal");
    expect(tempLevel(r(90, undefined, 100))).toBe("warn");
  });
  it("falls back to 85 / 100 °C when the chip reports neither (or absurd values)", () => {
    expect(tempLevel(r(84))).toBe("normal");
    expect(tempLevel(r(85))).toBe("warn");
    expect(tempLevel(r(100, 0, 65261))).toBe("crit");
  });
  it("is normal without a reading", () => {
    expect(tempLevel(undefined)).toBe("normal");
  });
});
