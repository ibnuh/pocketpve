import { describe, expect, it } from "vitest";
import { screenAt } from "./HostDown.tsx";

describe("screenAt", () => {
  it("names a storage, also from a link with a broken percent escape", () => {
    expect(screenAt("/storage/local%2Dlvm")?.title).toBe("local-lvm");
    expect(screenAt("/storage/%E0%A4%A")?.title).toBe("%E0%A4%A");
  });
});
