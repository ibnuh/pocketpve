import { describe, expect, it } from "vitest";
import type { ClusterResource, GuestResource } from "./pve-types.ts";
import {
  contentCounts,
  deleteBlock,
  deleteConfirmText,
  filterVolumes,
  groupVolumes,
  isDeletable,
  parseBackupName,
  parseVolid,
  sortVolumes,
  splitContent,
  storageTotals,
  storagesSoFar,
  toNum,
  volumePath,
  volumePathBlock,
  volumeVmid,
} from "./storage-queries.ts";
import type { StorageVolume } from "./storage-queries.ts";

const backup = (vmid: number, day: string, size: number, extra: Partial<StorageVolume> = {}): StorageVolume => ({
  volid: `usb-backups:backup/vzdump-lxc-${vmid}-2026_11_${day}-02_00_04.tar.zst`,
  content: "backup",
  format: "tar.zst",
  vmid,
  size,
  ctime: 1794000000 + Number(day) * 86400,
  ...extra,
});

const VOLS: StorageVolume[] = [
  backup(100, "08", 300, { notes: "nginxproxymanager" }),
  backup(100, "13", 500, { protected: 1 }),
  backup(9000, "02", 50),
  { volid: "local:iso/ubuntu-24.04.5.1-desktop-amd64.iso", content: "iso", format: "iso", size: 6000, ctime: 10 },
  { volid: "local-lvm:vm-103-disk-1", content: "images", format: "raw", size: 2000, ctime: "1794663061", vmid: 103 },
  { volid: "local-lvm:vm-103-cloudinit", content: "images", format: "raw", size: 4, ctime: "1794663066" },
];

describe("storagesSoFar", () => {
  const row = (node: string, storage: string, extra = {}) =>
    ({ id: `storage/${node}/${storage}`, type: "storage", node, storage, status: "available", plugintype: "dir", content: "iso", disk: 30, maxdisk: 100, ...extra }) as ClusterResource;

  it("gives the node's storages from the shared poll", () => {
    const rows = [row("a", "local"), row("b", "local"), row("a", "nas", { status: "unknown", disk: undefined, maxdisk: undefined })];
    expect(storagesSoFar("a", rows)).toEqual([
      { storage: "local", type: "dir", content: "iso", active: 1, used: 30, total: 100, avail: 70 },
      { storage: "nas", type: "dir", content: "iso", active: 0 },
    ]);
  });

  it("is unknown without rows or without their content types", () => {
    expect(storagesSoFar("a", undefined)).toBeUndefined();
    expect(storagesSoFar("a", [row("b", "local")])).toBeUndefined();
    expect(storagesSoFar("a", [row("a", "local"), row("a", "old", { content: undefined })])).toBeUndefined();
  });
});

describe("toNum", () => {
  it("accepts numbers and numeric strings only", () => {
    expect(toNum(5)).toBe(5);
    expect(toNum("1793501047")).toBe(1793501047);
    expect(toNum("N/A")).toBeUndefined();
    expect(toNum("")).toBeUndefined();
    expect(toNum(null)).toBeUndefined();
    expect(toNum(Number.NaN)).toBeUndefined();
  });
});

describe("volumePath", () => {
  it("keeps the slash of a volume id literal (the proxy rejects %2F)", () => {
    const p = volumePath("proxmox", "usb-backups", "usb-backups:backup/vzdump-lxc-100-2026_09_27-02_00_04.tar.zst");
    expect(p).toBe("nodes/proxmox/storage/usb-backups/content/usb-backups%3Abackup/vzdump-lxc-100-2026_09_27-02_00_04.tar.zst");
  });
  it("handles ids without a slash and nested paths", () => {
    expect(volumePath("n", "local-lvm", "local-lvm:vm-100-disk-0")).toBe("nodes/n/storage/local-lvm/content/local-lvm%3Avm-100-disk-0");
    expect(volumePath("n", "nfs", "nfs:103/vm-103-disk-0.qcow2")).toBe("nodes/n/storage/nfs/content/nfs%3A103/vm-103-disk-0.qcow2");
    expect(volumePath("n", "s", "s:iso/my image.iso")).toBe("nodes/n/storage/s/content/s%3Aiso/my%20image.iso");
    expect(volumePath("n", "s", "s:backup/a b?.zst")).toBe("nodes/n/storage/s/content/s%3Abackup/a%20b%3F.zst");
  });
  it("flags volume ids the proxy would refuse (server/src/pvepath.ts SEGMENT)", () => {
    for (const ok of [
      "local:backup/vzdump-lxc-100-2026_09_27-02_00_04.tar.zst",
      "pbs:backup/ct/104/2026-09-27T02:00:04Z",
      "local:iso/debian-13.1.0-amd64-netinst.iso",
      "local:import/appliance.ova/disk-0.vmdk",
      "local:snippets/user+data=v2,~x@y!.yaml",
    ])
      expect(volumePathBlock(ok), ok).toBeUndefined();
    for (const ok of ["local:iso/my image.iso", "local:iso/Debian (1).iso", "local:snippets/naïve.yaml", "local:iso/a#b.iso", "local:iso/50%.iso"])
      expect(volumePathBlock(ok), ok).toBeUndefined();
    for (const bad of ["local:iso/a\\b.iso", "local:iso/a\nb.iso", "local:iso/.."])
      expect(volumePathBlock(bad), bad).toMatch(/cannot send/);
  });
});

describe("parseVolid / parseBackupName / volumeVmid", () => {
  it("splits storage, path and name", () => {
    expect(parseVolid("local:iso/a.iso")).toEqual({ storage: "local", path: "iso/a.iso", name: "a.iso" });
    expect(parseVolid("local-lvm:vm-100-disk-0")).toEqual({ storage: "local-lvm", path: "vm-100-disk-0", name: "vm-100-disk-0" });
    expect(parseVolid("weird")).toEqual({ storage: "", path: "weird", name: "weird" });
  });
  it("reads guest type, vmid and time out of a vzdump name", () => {
    expect(parseBackupName("vzdump-qemu-103-2026_11_13-02_10_44.vma.zst")).toEqual({
      guestType: "qemu",
      vmid: 103,
      stamp: "2026-11-13 02:10:44",
    });
    expect(parseBackupName("ubuntu.iso")).toBeUndefined();
  });
  it("finds the vmid from the API field or the name", () => {
    expect(volumeVmid({ volid: "x:backup/a", vmid: "104" })).toBe(104);
    expect(volumeVmid({ volid: "local-lvm:vm-103-cloudinit" })).toBe(103);
    expect(volumeVmid({ volid: "local-lvm:base-9000-disk-0" })).toBe(9000);
    expect(volumeVmid({ volid: "b:backup/vzdump-lxc-112-2026_01_01-00_00_00.tar.zst" })).toBe(112);
    expect(volumeVmid({ volid: "local:iso/a.iso" })).toBeUndefined();
  });
});

describe("content types", () => {
  it("orders known types first", () => {
    expect(splitContent("import,backup,iso,snippets,vztmpl")).toEqual(["backup", "iso", "vztmpl", "snippets", "import"]);
    expect(splitContent("zzz,rootdir,images")).toEqual(["images", "rootdir", "zzz"]);
    expect(splitContent(undefined)).toEqual([]);
  });
  it("counts what is present", () => {
    expect(contentCounts(VOLS)).toEqual([
      { type: "images", count: 2 },
      { type: "backup", count: 3 },
      { type: "iso", count: 1 },
    ]);
  });
});

describe("filterVolumes", () => {
  it("filters by content type", () => {
    expect(filterVolumes(VOLS, { content: "backup" })).toHaveLength(3);
    expect(filterVolumes(VOLS, { content: "snippets" })).toHaveLength(0);
  });
  it("searches volid, notes, vmid and the resolved guest name with AND terms", () => {
    expect(filterVolumes(VOLS, { q: "NGINX" })).toHaveLength(1);
    expect(filterVolumes(VOLS, { q: "vzdump 9000" })).toHaveLength(1);
    expect(filterVolumes(VOLS, { q: "work", guestName: (id) => (id === 103 ? "work" : undefined) })).toHaveLength(2);
    expect(filterVolumes(VOLS, { q: "  " })).toHaveLength(VOLS.length);
  });
});

describe("sortVolumes", () => {
  it("sorts by name ascending, size and date descending, without mutating", () => {
    const before = VOLS.map((v) => v.volid);
    expect(sortVolumes(VOLS, "size")[0]?.volid).toContain("ubuntu");
    expect(sortVolumes(VOLS, "date")[0]?.volid).toBe("usb-backups:backup/vzdump-lxc-100-2026_11_13-02_00_04.tar.zst");
    expect(sortVolumes(VOLS, "name")[0]?.volid).toBe("local-lvm:vm-103-cloudinit");
    expect(VOLS.map((v) => v.volid)).toEqual(before);
  });
  it("treats string ctime as a number", () => {
    // The newer disk sorts last by name, so ignoring the string times would not put it first.
    const disk = (name: string, ctime: string): StorageVolume => ({ volid: `local-lvm:${name}`, content: "images", ctime });
    const d = sortVolumes([disk("vm-103-disk-0", "1794663061"), disk("vm-103-disk-1", "1794663066")], "date");
    expect(d[0]?.volid).toBe("local-lvm:vm-103-disk-1");
  });
});

describe("groupVolumes", () => {
  const guests = [{ id: "qemu/103", type: "qemu", node: "n", vmid: 103, name: "work" }] as GuestResource[];
  it("groups by guest, sums sizes, resolves the guest and keeps the rest by type", () => {
    const groups = groupVolumes(VOLS, guests);
    expect(groups.map((g) => g.key)).toEqual(["guest:100", "guest:103", "guest:9000", "type:iso"]);
    expect(groups[0]).toMatchObject({ vmid: 100, size: 800, latest: 1794000000 + 13 * 86400 });
    expect(groups[0]?.guest).toBeUndefined();
    expect(groups[1]).toMatchObject({ vmid: 103, size: 2004 });
    expect(groups[1]?.guest?.name).toBe("work");
    expect(groups[3]).toMatchObject({ content: "iso", size: 6000 });
  });
  it("can order guest groups by size", () => {
    expect(groupVolumes(VOLS, guests, true).map((g) => g.key)).toEqual(["guest:103", "guest:100", "guest:9000", "type:iso"]);
  });
});

describe("delete rules", () => {
  it("never offers delete for guest disks", () => {
    expect(isDeletable({ content: "images" })).toBe(false);
    expect(isDeletable({ content: "rootdir" })).toBe(false);
    expect(isDeletable({ content: "snippets" })).toBe(false);
    expect(isDeletable({ content: "backup" })).toBe(true);
    expect(isDeletable({ content: "iso" })).toBe(true);
    expect(isDeletable({ content: "vztmpl" })).toBe(true);
  });
  it("refuses protected backups", () => {
    expect(deleteBlock({ content: "backup", protected: 1 })).toMatch(/protected/);
    expect(deleteBlock({ content: "backup" })).toBeUndefined();
    expect(deleteBlock({ content: "images" })).toMatch(/Guest disks/);
  });
  it("asks for something typable", () => {
    expect(deleteConfirmText(VOLS[0] as StorageVolume)).toBe("100");
    expect(deleteConfirmText(VOLS[3] as StorageVolume)).toBe("delete");
  });
});

describe("storageTotals", () => {
  it("sums active storages and counts offline ones", () => {
    expect(
      storageTotals([
        { storage: "a", active: 1, enabled: 1, used: 10, total: 100, avail: 90 },
        { storage: "b", active: 0, enabled: 1, used: 0, total: 0 },
        { storage: "c", active: 0, enabled: 0 },
        { storage: "d", active: 1, enabled: 1, used: 5, total: 50, avail: 45 },
      ]),
    ).toEqual({ used: 15, total: 150, avail: 135, count: 4, offline: 1 });
  });
});
