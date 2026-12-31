import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollMotion } from "./media.ts";

afterEach(() => void vi.unstubAllGlobals());

describe("scrollMotion", () => {
  it.each([[true, "instant"], [false, "smooth"]])("with reduced motion %s scrolls %s", (matches, behavior) => {
    vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: matches && query === "(prefers-reduced-motion: reduce)" }) });
    expect(scrollMotion()).toBe(behavior);
  });
});
