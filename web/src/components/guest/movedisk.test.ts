import { describe, expect, it } from "vitest";
import { parseCopyProgress } from "../../lib/download-progress.ts";
import { fit, movableVolume, moveRequest, moveTargets, ownedBy, snapshotVolumes, unusedVolume } from "./movedisk.ts";

const GiB = 1024 ** 3;

describe("movable volumes", () => {
  it("takes storage-backed disks only", () => {
    expect(movableVolume("qemu", "scsi0", "local-lvm:vm-101-disk-0,iothread=1,size=32G")).toEqual({
      key: "scsi0", volid: "local-lvm:vm-101-disk-0", storage: "local-lvm", volume: "vm-101-disk-0", bytes: 32 * GiB,
    });
    for (const key of ["efidisk0", "tpmstate0"]) expect(movableVolume("qemu", key, "local-lvm:vm-101-disk-1,size=4M")).toBeDefined();
    for (const [key, value] of [
      ["ide2", "local:iso/debian.iso,media=cdrom"],
      ["ide2", "none,media=cdrom"],
      ["ide0", "local-lvm:vm-101-cloudinit,media=cdrom"],
      ["scsi1", "/dev/disk/by-id/ata-X,size=4T"],
      ["unused0", "local-lvm:vm-101-disk-3"],
      ["net0", "virtio,bridge=vmbr0"],
    ] as const)
      expect(movableVolume("qemu", key, value), key).toBeUndefined();
    expect(movableVolume("lxc", "rootfs", "local-lvm:subvol-112-disk-0,size=8G")?.key).toBe("rootfs");
    expect(movableVolume("lxc", "mp0", "/mnt/media,mp=/media")).toBeUndefined();
    expect(movableVolume("lxc", "mp1", "/dev/sdb1,mp=/x")).toBeUndefined();
    expect(unusedVolume("unused0", "local-lvm:vm-101-disk-3")?.volume).toBe("vm-101-disk-3");
    expect(unusedVolume("scsi0", "local-lvm:vm-101-disk-3")).toBeUndefined();
  });

  it("knows whose a volume is", () => {
    for (const v of ["local-lvm:vm-105-disk-0", "local:105/vm-105-disk-0.qcow2", "tank:base-9000-disk-0/vm-105-disk-0", "local:9000/base-9000-disk-0.qcow2/105/vm-105-disk-0.qcow2"])
      expect(ownedBy(v, 105), v).toBe(true);
    expect(ownedBy("local-lvm:vm-1050-disk-0", 105)).toBe(false);
    expect(ownedBy("tank:base-105-disk-0/vm-106-disk-0", 105)).toBe(false);
    expect(ownedBy("local-lvm:my-data", 105)).toBe(false);
  });

  it("collects what snapshots point to", () => {
    const set = snapshotVolumes("qemu", [{ scsi0: "local-lvm:vm-101-disk-0,size=8G", memory: 2048, ide2: "none,media=cdrom" }, { unused0: "nfs:101/vm-101-disk-1.raw" }]);
    expect([...set]).toEqual(["local-lvm:vm-101-disk-0", "nfs:101/vm-101-disk-1.raw"]);
  });
});

describe("copy progress", () => {
  it("reads the last percentage of a disk copy", () => {
    expect(parseCopyProgress(["drive-scsi0: transferred 1.2 GiB of 32.0 GiB (3.75%) in 2s", "drive-scsi0: transferred 9.6 GiB of 32.0 GiB (30.10%) in 9s"])).toBe(30);
    expect(parseCopyProgress(["transferred 528.0 KiB of 528.0 KiB (100.00%)"])).toBe(100);
    expect(parseCopyProgress(["create full clone of drive scsi0"])).toBeUndefined();
  });
});

describe("targets and space", () => {
  const storages = [
    { storage: "local", type: "dir", content: "iso,backup", active: 1 as const },
    { storage: "local-lvm", type: "lvmthin", content: "images,rootdir", active: 1 as const },
    { storage: "tank", type: "zfspool", content: "images,rootdir", active: 1 as const },
    { storage: "off", type: "lvm", content: "images,rootdir", active: 0 as const },
    { storage: "vmonly", type: "lvm", content: "images", active: 1 as const },
  ];

  it("offers active storages of the right content, not the current one", () => {
    expect(moveTargets("qemu", storages, "local-lvm").map((s) => s.storage)).toEqual(["tank", "vmonly"]);
    expect(moveTargets("lxc", storages, "local-lvm").map((s) => s.storage)).toEqual(["tank"]);
  });

  it("blocks a thick storage that is too small and warns for a thin one", () => {
    expect(fit({ type: "lvm", avail: 10 * GiB }, 8 * GiB)).toEqual({ level: "ok" });
    expect(fit({ type: "lvm", avail: 4 * GiB }, 8 * GiB)).toEqual({ level: "block", note: "too-big" });
    expect(fit({ type: "lvmthin", avail: 4 * GiB }, 8 * GiB)).toEqual({ level: "warn", note: "worst-case" });
    expect(fit({ type: "lvm" }, 8 * GiB).note).toBe("unknown");
    expect(fit({ type: "lvm", avail: GiB }, undefined).note).toBe("unknown");
  });

  it("builds the request, without delete unless asked and never with a target guest", () => {
    expect(moveRequest("qemu", "scsi0", "tank", false, "abc")).toEqual({ path: "move_disk", body: { disk: "scsi0", storage: "tank", digest: "abc" } });
    expect(moveRequest("lxc", "rootfs", "tank", true, undefined)).toEqual({ path: "move_volume", body: { volume: "rootfs", storage: "tank", delete: 1 } });
  });
});
