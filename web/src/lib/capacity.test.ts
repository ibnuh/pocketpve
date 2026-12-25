import { describe, expect, it } from "vitest";
import { formatOf, formatVcpus, guestPromises, isThinStorage, provisioned, times } from "./capacity.ts";
import type { GuestResource } from "./pve-types.ts";

const GiB = 1024 ** 3;
const guest = (vmid: number, o: Partial<GuestResource> = {}): GuestResource => ({
  id: `qemu/${vmid}`,
  type: "qemu",
  node: "pve",
  vmid,
  status: "running",
  maxmem: 4 * GiB,
  maxcpu: 2,
  ...o,
});

describe("guestPromises", () => {
  it("sums running guests apart from all guests of the node", () => {
    const p = guestPromises(
      [guest(1), guest(2, { status: "stopped", maxmem: 8 * GiB, maxcpu: 4 }), guest(3, { node: "other" }), guest(4, { template: 1 })],
      "pve",
      16,
    );
    expect(p).toEqual({ guests: 2, running: { mem: 4 * GiB, vcpus: 2 }, all: { mem: 12 * GiB, vcpus: 6 }, allThreadCts: 0, unknown: 0 });
  });

  it("leaves a container with every thread out of the vCPUs, but not a VM", () => {
    const p = guestPromises([guest(1, { type: "lxc", maxcpu: 16 }), guest(2, { maxcpu: 16 }), guest(3, { type: "lxc", maxcpu: 0.5 })], "pve", 16);
    expect(p.running).toEqual({ mem: 12 * GiB, vcpus: 16.5 });
    expect(p.allThreadCts).toBe(1);
  });

  it("counts guests with missing figures and keeps the sums numbers", () => {
    const sparse: GuestResource = { id: "lxc/9", type: "lxc", node: "pve", vmid: 9, status: "stopped" };
    const p = guestPromises([guest(1), sparse, guest(2, { maxmem: Number.NaN }), guest(3, { maxcpu: 0 })], "pve", 16);
    expect(p.unknown).toBe(3);
    expect(p.running).toEqual({ mem: 8 * GiB, vcpus: 4 });
    expect(p.all).toEqual({ mem: 8 * GiB, vcpus: 4 });
  });
});

describe("formatting", () => {
  it("shows one decimal where it matters", () => {
    expect(times(38, 16)).toBe("2.4x");
    expect(formatVcpus(38)).toBe("38");
    expect(formatVcpus(2.5000001)).toBe("2.5");
    expect(formatOf(46 * GiB, 64 * GiB)).toBe("46.0 of 64.0 GiB");
  });
});

describe("thin storage", () => {
  it("is only what is thin whatever its settings", () => {
    expect(["lvmthin", "rbd", "btrfs"].every(isThinStorage)).toBe(true);
    expect([undefined, "zfspool", "dir", "nfs", "lvm", "cephfs"].some(isThinStorage)).toBe(false);
  });

  it("sums guest disks once each, linked clones in full", () => {
    const disk = (volid: string, size: number | string, content = "images") => ({ volid, size, content });
    expect(
      provisioned([
        disk("s:base-9-disk-0", 8 * GiB),
        disk("s:base-9-disk-0/vm-10-disk-0", String(8 * GiB)),
        disk("s:subvol-11-disk-0", 4 * GiB, "rootdir"),
        disk("s:subvol-11-disk-0", 4 * GiB, "rootdir"),
        disk("s:iso/a.iso", GiB, "iso"),
      ]),
    ).toBe(20 * GiB);
  });

  it("says nothing when there is no guest disk to see, or one has no size", () => {
    expect(provisioned([])).toBeUndefined();
    expect(provisioned([{ volid: "s:a.iso", content: "iso", size: GiB }])).toBeUndefined();
    expect(provisioned([{ volid: "s:vm-1-disk-0", content: "images", size: GiB }, { volid: "s:vm-2-disk-0", content: "images" }])).toBeUndefined();
  });
});
