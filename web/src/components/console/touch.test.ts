import { describe, expect, it } from "vitest";
import { FingerSpeed, glide } from "./fling.ts";
import { wordAt } from "./touch.ts";

/** A finger moving by `v` px per ms, sampled every 16 ms for `ms`, lifted `rest` ms later. */
function swipe(v: number, ms = 200, rest = 0, every = 16): number {
  const speed = new FingerSpeed();
  let t = 0;
  for (; t <= ms; t += every) speed.add(t, 100 + v * t);
  return speed.at(t - every + rest);
}

describe("fling", () => {
  it("goes as fast as the finger did, either way, up to a limit", () => {
    expect(swipe(1.5)).toBeCloseTo(1.5);
    expect(swipe(-1.5)).toBeCloseTo(-1.5);
    expect(swipe(40)).toBe(6);
  });
  it("works on a phone too busy to report the finger often", () => {
    for (const every of [45, 60, 120]) expect(swipe(1.5, 300, 45, every)).toBeCloseTo(1.5);
  });
  it("needs a flick: not a slow drag, a tap, or a finger that rested first", () => {
    expect(swipe(0.1)).toBe(0);
    expect(swipe(2, 0)).toBe(0);
    expect(swipe(2, 200, 200)).toBe(0);
  });
  it("runs out by itself, and as far on a slow screen as on a fast one", () => {
    const run = (dt: number) => {
      let v = 2;
      let way = 0;
      for (let i = 0; v !== 0; i++) {
        expect(i).toBeLessThan(1000);
        const next = glide(v, dt);
        way += next.distance;
        v = next.v;
      }
      return way;
    };
    expect(run(16)).toBeGreaterThan(900);
    expect(Math.abs(run(16) - run(33))).toBeLessThan(20);
  });
});

describe("wordAt", () => {
  it("takes everything between blanks: paths, addresses, UPIDs", () => {
    const line = "  /etc/pve/lxc/112.conf  10.20.0.2:8006 ";
    expect(wordAt(line, 6)).toEqual({ start: 2, length: 21 });
    expect(wordAt(line, 38)).toEqual({ start: 25, length: 14 });
    expect(wordAt("ab", 0)).toEqual({ start: 0, length: 2 });
  });
  it("is nothing on a blank or outside the line", () => {
    expect([wordAt("a b", 1), wordAt("a b", 9), wordAt("", 0), wordAt("a", -1)]).toEqual([undefined, undefined, undefined, undefined]);
  });
});
