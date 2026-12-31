import { describe, expect, it } from "vitest";
import { matchesFilter, searchGuest, searchWords, withoutFilters } from "./guest-search.ts";

const ct = { type: "lxc" as const, vmid: 104, name: "grafana", tags: "monitoring;192.0.2.17" };
const find = (q: string, addresses?: string[], node?: string) => searchGuest(ct, searchWords(q), addresses, node);

describe("matchesFilter", () => {
  it("does not count a template as a stopped guest", () => {
    const template = { type: "qemu" as const, status: "stopped", template: 1 };
    expect(matchesFilter(template, "stopped")).toBe(false);
    expect(matchesFilter(template, "qemu")).toBe(true);
    expect(matchesFilter({ ...template, template: 0 }, "stopped")).toBe(true);
    expect(matchesFilter({ type: "lxc", status: "running", template: 0 }, "stopped")).toBe(false);
  });
});

describe("searchGuest", () => {
  it("finds a guest by its kind and number", () => {
    for (const q of ["ct 104", "CT104", "104", "ct"]) expect(find(q)).toBe("named");
    expect(find("vm 104")).toBeUndefined();
  });
  it("wants every word, from the name, the tags or the node", () => {
    expect(find("graf monitoring")).toBe("named");
    expect(find("grafana pve2", undefined, "pve2")).toBe("named");
    expect(find("graf backup")).toBeUndefined();
    expect(find("  ")).toBe("named");
  });
  it("says when only an address matched", () => {
    expect(find("2001:db8", ["2001:db8::5"])).toBe("address");
    expect(find("graf 198.51.100", ["198.51.100.4"])).toBe("address");
    expect(find("192.0.2.17", ["192.0.2.17"])).toBe("named");
    expect(find("198.51.100.9", ["198.51.100.4"])).toBeUndefined();
  });
});

describe("withoutFilters", () => {
  it("keeps the order", () => {
    expect(withoutFilters(new URLSearchParams("q=web&f=stopped&tag=prod&sort=cpu&dir=asc")).toString()).toBe("sort=cpu&dir=asc");
  });
});
