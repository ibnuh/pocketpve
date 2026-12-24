import { describe, expect, it } from "vitest";
import { sortGuests } from "./guest-sort.ts";
import type { GuestResource } from "./pve-types.ts";

const g = (vmid: number, name: string, extra: Partial<GuestResource> = {}) =>
  ({ id: `lxc/${vmid}`, type: "lxc", vmid, name, node: "pve", status: "running", ...extra }) as GuestResource;

const list = [g(9000, "debian-cloud", { template: 1 }), g(112, "jellyfin", { cpu: 0.5 }), g(110, "pihole", { cpu: 0.1 })];
const names = (l: GuestResource[]) => l.map((x) => x.name);

describe("sortGuests", () => {
  it("puts templates after real guests in the default order", () => {
    expect(names(sortGuests(list, "name", "asc"))).toEqual(["jellyfin", "pihole", "debian-cloud"]);
  });
  it("keeps them last when the names are reversed", () => {
    expect(names(sortGuests(list, "name", "desc"))).toEqual(["pihole", "jellyfin", "debian-cloud"]);
  });
  it("sorts by id and load as before, without touching the input", () => {
    expect(names(sortGuests(list, "vmid", "asc"))).toEqual(["pihole", "jellyfin", "debian-cloud"]);
    expect(names(sortGuests(list, "cpu", "desc"))).toEqual(["jellyfin", "pihole", "debian-cloud"]);
    expect(list[0]!.name).toBe("debian-cloud");
  });
  it("reads numbers in names as numbers, ignores case order, and settles equal names by id", () => {
    const l = [g(3, "web-10"), g(2, "Web-2"), g(5, "db"), g(4, "db")];
    expect(sortGuests(l, "name", "asc").map((x) => x.vmid)).toEqual([4, 5, 2, 3]);
  });
});
