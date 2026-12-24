import { afterEach, describe, expect, it, vi } from "vitest";
import { keepGuestCounts, readGuestCounts, UNSEEN_COUNTS } from "./guest-counts.ts";

function stubStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  });
  return map;
}

afterEach(() => vi.unstubAllGlobals());

describe("guest counts", () => {
  it("remembers the counts of each host", () => {
    stubStorage();
    const counts = { all: 18, running: 14, stopped: 4, qemu: 7, lxc: 11 };
    keepGuestCounts("home", counts);
    expect(readGuestCounts("home")).toEqual(counts);
    expect(readGuestCounts("lab")).toEqual(UNSEEN_COUNTS);
  });

  it("falls back when what is stored is not a set of counts", () => {
    const map = stubStorage();
    map.set("pocketpve.guestCounts.", '{"all":"<b>"}');
    expect(readGuestCounts(null)).toEqual(UNSEEN_COUNTS);
  });

  it("works without storage", () => {
    expect(() => keepGuestCounts(null, UNSEEN_COUNTS)).not.toThrow();
    expect(readGuestCounts(null)).toEqual(UNSEEN_COUNTS);
  });
});
