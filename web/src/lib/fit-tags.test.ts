import { describe, expect, it } from "vitest";
import { fitTags } from "./fit-tags.ts";

describe("fitTags", () => {
  const fit = (widths: number[], room: number) => fitTags(widths, room, 4, 16);

  it("takes them all when they fit exactly", () => {
    expect(fit([40, 40, 40], 128)).toBe(3);
    expect(fit([100], 100)).toBe(1);
  });

  it("keeps room for the count when they do not", () => {
    expect(fit([40, 40, 40], 127)).toBe(2);
    expect(fit([40, 40, 40], 103)).toBe(1);
  });

  it("shows one, cut off, when none fits", () => {
    expect(fit([200, 20], 100)).toBe(1);
    expect(fit([200], 100)).toBe(1);
  });
});
