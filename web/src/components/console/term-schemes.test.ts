import { describe, expect, it } from "vitest";
import { HARBOR, LIGHT_ANSI, SCHEMES, appScheme, parseColor, schemeColors } from "./term-schemes.ts";
import { contrast } from "../../lib/contrast.ts";

describe("schemes", () => {
  it("are complete and parseable", () => {
    expect(SCHEMES.length).toBeGreaterThanOrEqual(9);
    for (const s of SCHEMES) {
      if (!s.colors) continue;
      for (const [k, v] of Object.entries(s.colors)) expect(parseColor(v), `${s.id}.${k}`).toBeDefined();
      // Text must stand out from the background.
      expect(contrast(s.colors.foreground, s.colors.background), s.id).toBeGreaterThan(4.5);
    }
  });
  it("parses colours", () => {
    expect(parseColor("#fff")).toEqual([255, 255, 255]);
    expect(parseColor("#0b0d10")).toEqual([11, 13, 16]);
    expect(parseColor("rgb(1, 2, 3)")).toEqual([1, 2, 3]);
    expect(parseColor("rgba(1 2 3 / 50%)")).toEqual([1, 2, 3]);
    expect(parseColor("oklch(0.5 0.1 200)")).toBeUndefined();
  });
  it("matches the app theme, with a light-safe palette on light backgrounds", () => {
    const light = appScheme({ bg: "#f1f3f5", fg: "#12161c", accent: "#1d5bd0" });
    expect(light.background).toBe("#f1f3f5");
    expect(light.white).toBe(LIGHT_ANSI.white);
    expect(light.selectionBackground).toBe("rgba(29, 91, 208, 0.25)");
    expect(appScheme({ bg: "rgb(11, 13, 16)" }).foreground).toBe(HARBOR.foreground);
    expect(appScheme({}).background).toBe(HARBOR.background);
    expect(schemeColors("harbor")).toBe(HARBOR);
  });
});
