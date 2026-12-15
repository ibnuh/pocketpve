import { describe, expect, it } from "vitest";
import { rovingMove, rovingStop } from "./roving.ts";

describe("rovingStop", () => {
  it("is the selected item when it is enabled", () => {
    expect(rovingStop(2, [false, false, false])).toBe(2);
  });
  it("falls back to the first enabled item", () => {
    expect(rovingStop(-1, [true, false, false])).toBe(1);
    expect(rovingStop(0, [true, false, false])).toBe(1);
  });
  it("is -1 when everything is disabled", () => {
    expect(rovingStop(0, [true, true])).toBe(-1);
  });
});

describe("rovingMove", () => {
  const none = [false, false, false, false];
  it("moves with the arrows and wraps", () => {
    expect(rovingMove("ArrowRight", 0, none)).toBe(1);
    expect(rovingMove("ArrowRight", 3, none)).toBe(0);
    expect(rovingMove("ArrowLeft", 0, none)).toBe(3);
    expect(rovingMove("ArrowDown", 1, none)).toBe(2);
    expect(rovingMove("ArrowUp", 1, none)).toBe(0);
  });
  it("jumps to the ends with Home and End", () => {
    expect(rovingMove("Home", 2, none)).toBe(0);
    expect(rovingMove("End", 1, none)).toBe(3);
  });
  it("skips disabled items", () => {
    const d = [true, false, true, false];
    expect(rovingMove("ArrowRight", 1, d)).toBe(3);
    expect(rovingMove("ArrowRight", 3, d)).toBe(1);
    expect(rovingMove("ArrowLeft", 1, d)).toBe(3);
    expect(rovingMove("Home", 3, d)).toBe(1);
    expect(rovingMove("End", 1, d)).toBe(3);
  });
  it("ignores other keys and empty lists", () => {
    expect(rovingMove("Enter", 0, none)).toBeUndefined();
    expect(rovingMove("ArrowRight", 0, [])).toBeUndefined();
    expect(rovingMove("ArrowRight", 0, [true])).toBeUndefined();
  });
});
