import { describe, expect, it } from "vitest";
import { sameGuestRow, sameGuestRows } from "./guest-row.ts";
import type { GuestResource } from "./pve-types.ts";

const GiB = 1024 ** 3;
const base: GuestResource = {
  id: "lxc/112",
  type: "lxc",
  vmid: 112,
  node: "pve",
  name: "jellyfin",
  status: "running",
  tags: "media",
  cpu: 0.273,
  mem: 2.5 * GiB,
  maxmem: 4 * GiB,
  maxdisk: 16 * GiB,
  uptime: 90_000,
  netin: 1000,
};
const with_ = (change: Partial<GuestResource>) => ({ ...base, ...change });

describe("sameGuestRow", () => {
  it("ignores what React does not draw: a poll goes through no row", () => {
    const next = with_({ cpu: 0.99, mem: 4 * GiB, maxmem: 8 * GiB, uptime: 90_005, netin: 5000, netout: 1, disk: GiB });
    expect(sameGuestRow(base, next)).toBe(true);
    expect(sameGuestRow(base, next, true)).toBe(true);
  });

  it.each<[string, Partial<GuestResource>]>([
    ["id", { id: "qemu/112" }],
    ["type", { type: "qemu" }],
    ["vmid", { vmid: 113 }],
    ["node", { node: "pve2" }],
    ["name", { name: "jellyfin-2" }],
    ["status", { status: "stopped" }],
    ["template", { template: 1 }],
    ["lock", { lock: "backup" }],
    ["tags", { tags: "media;dns" }],
    ["disk size", { maxdisk: 32 * GiB }],
    ["uptime", { uptime: 200_000 }],
  ])("sees a change of %s", (_, change) => {
    expect(sameGuestRow(base, with_(change))).toBe(false);
    expect(sameGuestRow(base, with_(change), true)).toBe(false);
  });

  it("follows the table's longer uptime", () => {
    const hours = with_({ uptime: 93_600 });
    expect(sameGuestRow(base, hours)).toBe(true);
    expect(sameGuestRow(base, hours, true)).toBe(false);
  });
});

describe("sameGuestRows", () => {
  const other = with_({ id: "lxc/113", vmid: 113 });
  it("sees a guest that comes, goes or moves, and no new numbers", () => {
    expect(sameGuestRows([base, other], [with_({ cpu: 0.9 }), other])).toBe(true);
    expect(sameGuestRows([base, other], [other, base])).toBe(false);
    expect(sameGuestRows([base, other], [base])).toBe(false);
    expect(sameGuestRows([base], [base, other])).toBe(false);
  });
});
