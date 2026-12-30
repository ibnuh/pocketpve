import { describe, expect, it } from "vitest";
import { GO_KEYS, GO_WINDOW_MS, goStep } from "./go-keys.ts";

describe("goStep", () => {
  it("goes to a screen on g and its letter", () => {
    expect(goStep(undefined, "g", 100)).toEqual({ armedAt: 100 });
    expect(goStep(100, "s", 400)).toEqual({ to: "/storage" });
    expect(goStep(100, "g", 400)).toEqual({ to: "/guests" });
    expect(goStep(100, ",", 100 + GO_WINDOW_MS)).toEqual({ to: "/settings" });
  });

  it("forgets the g after a second or on a key that goes nowhere", () => {
    expect(goStep(100, "s", 101 + GO_WINDOW_MS)).toEqual({});
    expect(goStep(100, "g", 101 + GO_WINDOW_MS)).toEqual({ armedAt: 101 + GO_WINDOW_MS });
    expect(goStep(100, "x", 200)).toEqual({});
    expect(goStep(undefined, "s", 100)).toEqual({});
    expect(goStep(undefined, "G", 100)).toEqual({});
  });

  it("gives each screen one letter", () => {
    expect(new Set(GO_KEYS.map((x) => x.key)).size).toBe(GO_KEYS.length);
  });
});
