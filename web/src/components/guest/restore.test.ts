import { describe, expect, it } from "vitest";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import {
  backupGuestType,
  defaultStorage,
  diskContent,
  describeCpu,
  fitsStorage,
  parseBackupConfig,
  restoreBody,
  restoreFormBlock,
  restoreNeed,
  suggestVmid,
  vmidError,
} from "./restore.ts";
import { storagesFor } from "./create.ts";

const GiB = 1024 ** 3;

// Real `extractconfig` output of a CT 9000 backup (proxmox host).
const CT_CONFIG =
  "#Throwaway container for testing PocketPVE. Safe to delete.\narch: amd64\ncores: 1\nhostname: pocketpve-test\nmemory: 256\nonboot: 0\nostype: debian\nrootfs: local-lvm:vm-9000-disk-0,size=1G\nswap: 0\ntags: pocketpve-test\nunprivileged: 1\n";

// Shape of a real VM backup config (VM 103), values shortened.
const VM_CONFIG = [
  "agent: enabled=1,fstrim_cloned_disks=1",
  "bios: ovmf",
  "boot: order=scsi0",
  "cores: 20",
  "efidisk0: local-lvm:vm-103-disk-0,efitype=4m,pre-enrolled-keys=0,size=4M",
  "ide2: local-lvm:vm-103-cloudinit,media=cdrom",
  "ide0: local:iso/debian.iso,media=cdrom,size=600M",
  "memory: 32768",
  "name: work",
  "net0: virtio=BC:24:11:00:00:01,bridge=vmbr0",
  "scsi0: local-lvm:vm-103-disk-1,cache=none,discard=on,iothread=1,size=196G,ssd=1",
  "unused0: local-lvm:vm-103-disk-7",
  "sockets: 2",
  "#qmdump#map:efidisk0:drive-efidisk0:local-lvm:raw:",
  "#qmdump#map:scsi0:drive-scsi0:local-lvm:raw:",
  "",
  "[before-upgrade]",
  "cores: 4",
  "scsi1: local-lvm:vm-103-disk-9,size=1T",
].join("\n");

describe("parseBackupConfig", () => {
  it("reads a container backup", () => {
    expect(parseBackupConfig(CT_CONFIG, "lxc")).toEqual({
      name: "pocketpve-test",
      cores: 1,
      memory: 256,
      swap: 0,
      ostype: "debian",
      unprivileged: true,
      disks: [{ key: "rootfs", storage: "local-lvm", size: "1 GiB", bytes: GiB, mountpoint: "/" }],
      diskBytes: GiB,
    });
  });

  it("reads a VM backup, skipping CD drives, cloud-init, unused volumes, comments and snapshots", () => {
    const s = parseBackupConfig(VM_CONFIG, "qemu");
    expect(s.name).toBe("work");
    expect(s.cores).toBe(20);
    expect(s.sockets).toBe(2);
    expect(s.memory).toBe(32768);
    expect(s.disks.map((d) => d.key)).toEqual(["efidisk0", "scsi0"]);
    expect(s.disks[1]).toEqual({ key: "scsi0", storage: "local-lvm", size: "196 GiB", bytes: 196 * GiB });
    expect(s.diskBytes).toBe(196 * GiB + 4 * 1024 ** 2);
    expect(s.swap).toBeUndefined();
  });

  it("reads memory written as a property string", () => {
    expect(parseBackupConfig("memory: current=4096,max=65536\n", "qemu").memory).toBe(4096);
    expect(parseBackupConfig("memory: lots\n", "qemu").memory).toBeUndefined();
  });

  it("skips lxc bind mounts and copes with junk", () => {
    const s = parseBackupConfig("rootfs: tank:subvol-1-disk-0,size=8G\nmp0: /srv/media,mp=/media\nmp1: tank:subvol-1-disk-1,mp=/data,size=2G\n", "lxc");
    expect(s.disks.map((d) => [d.key, d.mountpoint])).toEqual([
      ["rootfs", "/"],
      ["mp1", "/data"],
    ]);
    expect(s.diskBytes).toBe(10 * GiB);
    expect(parseBackupConfig(undefined, "qemu")).toEqual({ disks: [] });
    expect(parseBackupConfig("garbage\n: x\n", "qemu")).toEqual({ disks: [] });
    expect(parseBackupConfig("scsi0: local-lvm:vm-1-disk-0", "qemu").diskBytes).toBeUndefined();
  });
});

describe("describeCpu", () => {
  it("names cores and sockets", () => {
    expect(describeCpu({ cores: 1 })).toBe("1 core");
    expect(describeCpu({ cores: 4, sockets: 1 })).toBe("4 cores");
    expect(describeCpu({ cores: 4, sockets: 2 })).toBe("2 sockets × 4 cores");
    expect(describeCpu({})).toBeUndefined();
  });
});

describe("backupGuestType", () => {
  it("uses subtype, the file name or the PBS path", () => {
    expect(backupGuestType({ volid: "x:backup/whatever", subtype: "qemu" })).toBe("qemu");
    expect(backupGuestType({ volid: "usb-backups:backup/vzdump-lxc-9000-2026_11_20-02_30_17.tar.zst" })).toBe("lxc");
    expect(backupGuestType({ volid: "local:backup/vzdump-qemu-103-2026_11_19-02_02_02.vma.zst" })).toBe("qemu");
    expect(backupGuestType({ volid: "pbs:backup/vm/103/2026-11-19T02:02:02Z" })).toBe("qemu");
    expect(backupGuestType({ volid: "pbs:backup/ct/9000/2026-11-19T02:02:02Z" })).toBe("lxc");
    expect(backupGuestType({ volid: "local:iso/debian.iso" })).toBeUndefined();
  });
});

const STORAGES: NodeStorage[] = [
  { storage: "local", content: "snippets,vztmpl,import,iso,backup", avail: 27 * GiB, active: 1, enabled: 1 },
  { storage: "local-lvm", content: "rootdir,images", avail: 25 * GiB, active: 1, enabled: 1 },
  { storage: "vms-only", content: "images", avail: 100 * GiB, active: 1 },
  { storage: "cts-only", content: " rootdir ", avail: 100 * GiB },
  { storage: "offline", content: "images,rootdir", active: 0 },
  { storage: "disabled", content: "images,rootdir", enabled: 0 },
];

describe("target storage", () => {
  it("offers only enabled, active storages with the right content type", () => {
    expect(storagesFor(STORAGES, diskContent("qemu")).map((s) => s.storage)).toEqual(["local-lvm", "vms-only"]);
    expect(storagesFor(STORAGES, diskContent("lxc")).map((s) => s.storage)).toEqual(["local-lvm", "cts-only"]);
    expect(storagesFor(undefined, diskContent("lxc"))).toEqual([]);
  });

  it("prefers the guest's or the backup's storage when it is a target", () => {
    const t = storagesFor(STORAGES, diskContent("lxc"));
    expect(defaultStorage(t, "cts-only", "local-lvm")).toBe("cts-only");
    expect(defaultStorage(t, "gone", "local-lvm")).toBe("local-lvm");
    expect(defaultStorage(t, undefined, "local")).toBe("local-lvm"); // local holds no CT volumes
    expect(defaultStorage([])).toBe("");
  });

  it("compares free space with the disk sizes, else the archive size", () => {
    const summary = parseBackupConfig(CT_CONFIG, "lxc");
    expect(restoreNeed(summary, 200e6)).toBe(GiB);
    expect(restoreNeed({ disks: [] }, 200e6)).toBe(200e6);
    expect(restoreNeed(undefined, undefined)).toBeUndefined();
    expect(fitsStorage({ avail: 2 * GiB }, GiB)).toBe(true);
    expect(fitsStorage({ avail: GiB / 2 }, GiB)).toBe(false);
    expect(fitsStorage({}, GiB)).toBeUndefined();
    expect(fitsStorage({ avail: GiB }, undefined)).toBeUndefined();
  });
});

describe("form validation", () => {
  it("checks the new VMID", () => {
    const used = [100, 103, 9000];
    expect(vmidError("", used)).toMatch(/Enter/);
    expect(vmidError("9a", used)).toMatch(/Digits/);
    expect(vmidError("99", used)).toMatch(/Between/);
    expect(vmidError("1000000000", used)).toMatch(/Between/);
    expect(vmidError("9000", used)).toMatch(/in use/);
    expect(vmidError(" 9001 ", used)).toBeUndefined();
  });

  it("suggests the backup's own id when it is free, else the next id", () => {
    expect(suggestVmid(9000, [9000], 118)).toBe(118);
    expect(suggestVmid(9000, [103], 118)).toBe(9000);
    expect(suggestVmid(undefined, [], 118)).toBe(118);
    expect(suggestVmid(9000, [9000], undefined)).toBeUndefined();
  });

  it("blocks submit with the most important reason", () => {
    const base = { mode: "replace" as const, type: "lxc" as const, block: undefined, running: false, storage: "local-lvm" };
    expect(restoreFormBlock(base)).toBeUndefined();
    expect(restoreFormBlock({ ...base, block: "read-only", running: true })).toBe("read-only");
    expect(restoreFormBlock({ ...base, running: true })).toMatch(/Stop/);
    expect(restoreFormBlock({ ...base, mode: "new", running: true })).toBeUndefined();
    expect(restoreFormBlock({ ...base, mode: "new", vmidError: "in use" })).toBe("in use");
    expect(restoreFormBlock({ ...base, mode: "new", nameError: "bad" })).toBe("bad");
    expect(restoreFormBlock({ ...base, storage: "" })).toMatch(/storage/);
    expect(restoreFormBlock({ ...base, type: "qemu", storage: "" })).toBeUndefined();
  });
});

describe("restoreBody", () => {
  const ct = "usb-backups:backup/vzdump-lxc-9000-2026_11_20-02_30_17.tar.zst";
  const vm = "usb-backups:backup/vzdump-qemu-103-2026_11_19-02_02_02.vma.zst";

  it("replaces a VM with archive + force", () => {
    expect(restoreBody({ mode: "replace", type: "qemu", vmid: 106, volid: vm })).toEqual({ vmid: 106, archive: vm, force: 1 });
    // name and unique belong to a new guest only
    expect(restoreBody({ mode: "replace", type: "qemu", vmid: 106, volid: vm, name: "x", unique: true, start: true, storage: "local-lvm" })).toEqual({
      vmid: 106,
      archive: vm,
      storage: "local-lvm",
      force: 1,
      start: 1,
    });
  });

  it("replaces a CT with ostemplate + restore + force and its storage", () => {
    expect(restoreBody({ mode: "replace", type: "lxc", vmid: 9000, volid: ct, storage: "local-lvm" })).toEqual({
      vmid: 9000,
      ostemplate: ct,
      restore: 1,
      storage: "local-lvm",
      force: 1,
    });
  });

  it("never sends force for a new guest", () => {
    const vmNew = restoreBody({ mode: "new", type: "qemu", vmid: 9001, volid: vm, storage: "", name: " copy ", unique: true, start: true });
    expect(vmNew).toEqual({ vmid: 9001, archive: vm, name: "copy", unique: 1, start: 1 });
    const ctNew = restoreBody({ mode: "new", type: "lxc", vmid: 9001, volid: ct, storage: "local-lvm", name: "pocketpve-test-restore", unique: false, start: false });
    expect(ctNew).toEqual({ vmid: 9001, ostemplate: ct, restore: 1, storage: "local-lvm", hostname: "pocketpve-test-restore" });
    expect(restoreBody({ mode: "new", type: "lxc", vmid: 9001, volid: ct, storage: "local-lvm", name: "  " })).not.toHaveProperty("hostname");
  });
});

describe("disks the backup does not hold", () => {
  it("marks a VM disk with backup=0 and a mount point without backup=1", () => {
    const vm = parseBackupConfig("scsi0: local-lvm:vm-1-disk-0,size=8G\nscsi1: local-lvm:vm-1-disk-1,backup=0,size=8G\n", "qemu");
    expect(vm.disks.map((d) => !!d.excluded)).toEqual([false, true]);
    const ct = parseBackupConfig("rootfs: local-lvm:vm-2-disk-0,size=8G\nmp0: local-lvm:vm-2-disk-1,mp=/a,size=1G\nmp1: local-lvm:vm-2-disk-2,mp=/b,backup=1,size=1G\n", "lxc");
    expect(ct.disks.map((d) => !!d.excluded)).toEqual([false, true, false]);
  });
});
