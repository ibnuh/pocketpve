import { describe, expect, it } from "vitest";
import { DEFAULT_KEYS } from "./keybar-config.ts";
import {
  ARROW_KEY_IDS,
  KEY_LAYOUTS,
  MOD_KEY_IDS,
  PAD_DRAG_THRESHOLD,
  PAD_REPEAT_FAST,
  PAD_REPEAT_SLOW,
  effectiveLayout,
  fixedKeyIds,
  padDragArrow,
  padRepeatInterval,
  padTapArrow,
  planBar,
  splitInHalf,
} from "./keybar-layout.ts";
import type { BarPlan } from "./keybar-layout.ts";

const k = (ids: readonly string[]) => ids.map((id) => ({ id }));
const ids = (list: { id: string }[]) => list.map((x) => x.id);
const stripIds = (p: BarPlan<{ id: string }>): string[] =>
  "strip1" in p ? [...ids(p.strip1), ...ids(p.strip2)] : ids(p.strip);

describe("layouts", () => {
  it("classic is today's bar: 8 on top, the rest scroll; one strip in compact mode", () => {
    const keys = k(DEFAULT_KEYS);
    const p = planBar("classic", keys, false);
    expect(p.layout).toBe("classic");
    if (p.layout !== "classic") return;
    expect(ids(p.top)).toEqual(DEFAULT_KEYS.slice(0, 8));
    expect(ids(p.strip)).toEqual(DEFAULT_KEYS.slice(8));
    const c = planBar("classic", keys, true);
    expect(c.layout === "classic" && c.top.length).toBe(0);
    expect(stripIds(c)).toEqual([...DEFAULT_KEYS]);
  });

  it("two-row layouts fall back to compact when there is little height", () => {
    expect(effectiveLayout("laptop", true)).toBe("compact");
    expect(effectiveLayout("split", true)).toBe("compact");
    expect(effectiveLayout("pad", true)).toBe("compact");
    expect(effectiveLayout("compact", true)).toBe("compact");
    expect(effectiveLayout("classic", true)).toBe("classic");
    for (const l of KEY_LAYOUTS) expect(effectiveLayout(l, false)).toBe(l);
  });

  it("never shows a fixed key in a strip, keeps the user's order and custom keys", () => {
    const user = [...DEFAULT_KEYS, "shift", "c:k1", "f1"];
    for (const layout of KEY_LAYOUTS)
      for (const compact of [false, true]) {
        const p = planBar(layout, k(user), compact);
        const fixed = new Set(fixedKeyIds(p.layout));
        const strip = stripIds(p);
        expect(strip.filter((id) => fixed.has(id)), `${layout} ${compact}`).toEqual([]);
        const expected = user.filter((id) => !fixed.has(id));
        // classic keeps its first row out of the strip, the others show every other key
        if (p.layout === "classic") expect([...ids(p.top), ...strip]).toEqual(user);
        else expect(strip).toEqual(expected);
        expect(strip).toContain("c:k1");
      }
  });

  it("fixed keys are the modifiers and arrows, except in classic", () => {
    expect(fixedKeyIds("classic")).toEqual([]);
    for (const l of ["laptop", "compact", "split", "pad"] as const) expect([...fixedKeyIds(l)].sort()).toEqual([...MOD_KEY_IDS, ...ARROW_KEY_IDS].sort());
  });

  it("laptop and pad split the strip in order, first half on row 1", () => {
    const p = planBar("laptop", k(["esc", "a", "b", "up", "c", "d", "e"]), false);
    expect(p.layout).toBe("laptop");
    if (p.layout !== "laptop") return;
    expect(ids(p.strip1)).toEqual(["a", "b", "c"]);
    expect(ids(p.strip2)).toEqual(["d", "e"]);
    expect(splitInHalf([])).toEqual([[], []]);
    expect(splitInHalf([1])).toEqual([[1], []]);
    expect(splitInHalf([1, 2, 3, 4])).toEqual([[1, 2], [3, 4]]);
  });

  it("handles an empty bar", () => {
    for (const l of KEY_LAYOUTS) expect(stripIds(planBar(l, [], false))).toEqual([]);
  });
});

describe("swipe pad", () => {
  const r = 38;
  it("does nothing for a tap in the centre", () => {
    expect(padTapArrow(0, 0, r)).toBeUndefined();
    expect(padTapArrow(10, -5, r)).toBeUndefined();
  });
  it("sends the arrow of the edge that was tapped", () => {
    expect(padTapArrow(0, -30, r)).toBe("ArrowUp");
    expect(padTapArrow(0, 30, r)).toBe("ArrowDown");
    expect(padTapArrow(-30, 2, r)).toBe("ArrowLeft");
    expect(padTapArrow(30, -2, r)).toBe("ArrowRight");
    // diagonals pick the dominant axis, an exact tie goes horizontal
    expect(padTapArrow(20, -25, r)).toBe("ArrowUp");
    expect(padTapArrow(25, 20, r)).toBe("ArrowRight");
    expect(padTapArrow(-20, 20, r)).toBe("ArrowLeft");
  });
  it("needs a drag past the threshold", () => {
    expect(padDragArrow(0, -(PAD_DRAG_THRESHOLD - 1))).toBeUndefined();
    expect(padDragArrow(0, -PAD_DRAG_THRESHOLD)).toBe("ArrowUp");
    expect(padDragArrow(40, 10)).toBe("ArrowRight");
    expect(padDragArrow(-3, 30)).toBe("ArrowDown");
  });
  it("repeats faster the further the finger goes", () => {
    expect(padRepeatInterval(PAD_DRAG_THRESHOLD)).toBe(PAD_REPEAT_SLOW);
    expect(padRepeatInterval(0)).toBe(PAD_REPEAT_SLOW);
    expect(padRepeatInterval(PAD_DRAG_THRESHOLD + 24)).toBeLessThan(PAD_REPEAT_SLOW);
    expect(padRepeatInterval(PAD_DRAG_THRESHOLD + 24)).toBeGreaterThan(PAD_REPEAT_FAST);
    expect(padRepeatInterval(500)).toBe(PAD_REPEAT_FAST);
  });
});
