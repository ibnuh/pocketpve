import { describe, expect, it } from "vitest";
import { inAppPath, notAllClear, withCurrent } from "./alerts.ts";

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

describe("notAllClear", () => {
  const host = (id: string, reachable = true, checkedAt: number | null = 1) => ({ id, name: id, reachable, checkedAt, open: 0, critical: 0 });
  it("is an all-clear only when every host shown was checked and answers", () => {
    expect(notAllClear({ hosts: [host("a"), host("b")] }, "all")).toBeNull();
    expect(notAllClear({ hosts: [host("a", true, null)] }, "all")?.title).toBe("Not checked yet");
    expect(notAllClear({ hosts: [host("a", false)] }, "all")?.title).toBe("Proxmox is not answering");
    expect(notAllClear({ hosts: [host("a"), host("b", false), host("c", false)] }, "all")?.title).toBe("b, c are not answering");
    expect(notAllClear({ hosts: [host("a"), host("b", false)] }, "a")).toBeNull();
  });
});

describe("withCurrent", () => {
  it("adds a value set through the API, in order, and leaves an offered one alone", () => {
    expect(withCurrent([70, 80, 90], 90)).toEqual([70, 80, 90]);
    expect(withCurrent([70, 80, 90], 62)).toEqual([62, 70, 80, 90]);
    expect(withCurrent([1, 2, 3, 5, 10, 15], 60)).toEqual([1, 2, 3, 5, 10, 15, 60]);
  });
});
