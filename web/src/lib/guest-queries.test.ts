import { describe, expect, it } from "vitest";
import { supportsBackup } from "./guest-queries.ts";

describe("supportsBackup", () => {
  it("looks for the backup content type", () => {
    expect(supportsBackup({ storage: "local", content: "vztmpl,iso,backup" })).toBe(true);
    expect(supportsBackup({ storage: "local-lvm", content: "rootdir,images" })).toBe(false);
    expect(supportsBackup({ storage: "x" })).toBe(false);
  });
});
