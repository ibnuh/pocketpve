import { describe, expect, it } from "vitest";
import { dayLabel, groupByDay, isActivityKind } from "./activity.ts";

describe("activity helpers", () => {
  it("groups newest-first events by local day", () => {
    const noon = new Date(2026, 10, 20, 12).getTime();
    const days = groupByDay([{ ts: noon + 1000 }, { ts: noon }, { ts: noon - 86_400_000 }, { ts: noon - 2 * 86_400_000 }]);
    expect(days.map((d) => d.events.length)).toEqual([2, 1, 1]);
    expect(dayLabel(days[0]!.first, noon)).toBe("Today");
    expect(dayLabel(days[1]!.first, noon)).toBe("Yesterday");
  });
  it("knows the filter kinds", () => {
    expect(isActivityKind("auth")).toBe(true);
    expect(isActivityKind("toString")).toBe(false);
    expect(isActivityKind(null)).toBe(false);
  });
});
