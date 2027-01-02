import { describe, expect, it } from "vitest";
import { CPU_LEVELS, MEM_LEVELS } from "../../lib/guest-row.ts";
import { meterLook } from "./Meter.tsx";

const cpu = (v: number | undefined) => meterLook(v, CPU_LEVELS.warnAt, CPU_LEVELS.critAt);

describe("meterLook", () => {
  it("changes colour where the level does, also under the same percentage", () => {
    expect(cpu(0.799).text).toBe(cpu(0.801).text);
    expect(cpu(0.799).fill).not.toBe(cpu(0.801).fill);
    expect(cpu(0.949).fill).not.toBe(cpu(0.951).fill);
    const mem = (v: number) => meterLook(v, MEM_LEVELS.warnAt, MEM_LEVELS.critAt).fill;
    expect(mem(0.849)).not.toBe(mem(0.851));
  });

  it("stays within the track, and shows a little of any use at all", () => {
    expect(cpu(0)).toMatchObject({ now: 0, text: "0.0%", width: "0%" });
    expect(cpu(0.001).width).toBe("2%");
    expect(cpu(1.7)).toMatchObject({ now: 100, text: "100%", width: "100%" });
  });

  it("says unknown, and gives no number, where there is none", () => {
    expect(cpu(undefined)).toMatchObject({ now: undefined, text: "unknown", width: "0%" });
    expect(cpu(Number.NaN).now).toBeUndefined();
  });
});
