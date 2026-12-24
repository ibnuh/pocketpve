import { describe, expect, it } from "vitest";
import { inAppPath } from "./alerts.ts";

describe("inAppPath", () => {
  const origin = "https://app.test";
  it("keeps the app's own links", () => {
    for (const url of ["/", "/guests/qemu/106?host=home", "/approvals?id=x#top"]) expect(inAppPath(url, origin)).toBe(url);
  });
  it("refuses whatever the browser would take to another site", () => {
    for (const url of ["//evil.test", "/\\evil.test", "/\t/evil.test", "/\n\\evil.test", "/x/..//evil.test", "https://evil.test/", "javascript:alert(1)", ""])
      expect(inAppPath(url, origin), JSON.stringify(url)).toBeNull();
  });
});
