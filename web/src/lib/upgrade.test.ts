import { describe, expect, it } from "vitest";
import { ARM_MS, armUpgrade, disarmUpgrade, upgradeArmed } from "./upgrade.ts";

describe("upgrade arming", () => {
  it("is good for one run, shortly after the confirmation", () => {
    expect(upgradeArmed(1000)).toBe(false);
    armUpgrade(1000);
    expect(upgradeArmed(1000)).toBe(true);
    expect(upgradeArmed(1000 + ARM_MS - 1)).toBe(true);
    expect(upgradeArmed(1000 + ARM_MS)).toBe(false);
    disarmUpgrade();
    expect(upgradeArmed(1001)).toBe(false);
  });
  it("is only for what was confirmed", () => {
    armUpgrade(1000, "ct:101");
    expect([upgradeArmed(1001), upgradeArmed(1001, "ct:102"), upgradeArmed(1001, "ct:101")]).toEqual([false, false, true]);
    disarmUpgrade();
  });
});
