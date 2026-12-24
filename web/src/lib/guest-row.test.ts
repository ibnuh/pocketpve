import { describe, expect, it } from "vitest";
import { sameGuestRow } from "./guest-row.ts";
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
  it("ignores numbers the row does not draw or draws the same", () => {
    const next = with_({ netin: 5000, netout: 1, disk: GiB, cpu: 0.2712, mem: 2.501 * GiB, uptime: 90_005 });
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
    ["CPU percent", { cpu: 0.29 }],
    ["memory percent", { mem: 3 * GiB }],
    ["uptime", { uptime: 200_000 }],
  ])("sees a change of %s", (_, change) => {
    expect(sameGuestRow(base, with_(change))).toBe(false);
    expect(sameGuestRow(base, with_(change), true)).toBe(false);
  });

  it("sees a meter change colour under the same percentage", () => {
    expect(sameGuestRow(with_({ cpu: 0.799 }), with_({ cpu: 0.801 }))).toBe(false);
    expect(sameGuestRow(with_({ mem: 0.849 * 4 * GiB }), with_({ mem: 0.851 * 4 * GiB }))).toBe(false);
  });

  it("follows the table's longer uptime and its sizes", () => {
    const hours = with_({ uptime: 93_600 });
    expect(sameGuestRow(base, hours)).toBe(true);
    expect(sameGuestRow(base, hours, true)).toBe(false);
    const disk = with_({ maxdisk: 32 * GiB });
    expect(sameGuestRow(base, disk)).toBe(true);
    expect(sameGuestRow(base, disk, true)).toBe(false);
  });
});
