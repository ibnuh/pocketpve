import { describe, expect, it } from "vitest";
import { agentEnabled, backupType, memoryFits, ownVolumeStorage, parseArchive, sanitise, spaceNeeded, startBlocker } from "./restore-test.ts";
import { QEMU_ARCHIVE, LXC_ARCHIVE } from "./restore-test.fake.ts";
import { cpuTimer } from "./test-cpu.ts";

const GiB = 1024 ** 3;

describe("restore test decisions", () => {
  it("knows its own volumes in every storage layout", () => {
    for (const [value, storage] of [
      ["local-lvm:vm-104-disk-0,size=8G", "local-lvm"],
      ["tank:subvol-104-disk-1,mp=/data", "tank"],
      ["local:104/vm-104-disk-0.qcow2,iothread=1", "local"],
      ["ceph:base-104-disk-0", "ceph"],
      ["local-lvm:vm-104-cloudinit,media=cdrom", "local-lvm"],
    ])
      expect(ownVolumeStorage(value!, 104)).toBe(storage);
    for (const value of [
      "local-lvm:vm-1040-disk-0",
      "local-lvm:base-103-disk-0/vm-104-disk-0",
      "local:103/vm-104-disk-0.qcow2",
      "local-lvm:vm-104-state-before",
      "/dev/pve/vm-104-disk-0",
      "local:iso/vm-104-disk-0.iso",
      "local-lvm:vm-104-disk-0,import-from=local-lvm:vm-103-disk-0",
    ])
      expect(ownVolumeStorage(value, 104)).toBeNull();
  });

  it("reads the backup's config without the snapshots, but takes their disk owners", () => {
    expect(parseArchive("qemu", `${QEMU_ARCHIVE}[before]\nmemory: 1\nscsi0: local-lvm:vm-190-disk-0,size=1G\n`)).toMatchObject({
      memoryBytes: 4 * GiB,
      diskBytes: 16 * GiB + 8 * GiB,
      agent: true,
      name: "web",
      firstStorage: "local-lvm",
      owners: [103, 190],
    });
    // The bind mount is not restored.
    expect(parseArchive("lxc", LXC_ARCHIVE)).toMatchObject({ diskBytes: 8 * GiB, agent: false, name: "pihole" });
    expect(parseArchive("qemu", "scsi0: local-lvm:vm-103-disk-0\n").diskBytes).toBeNull();
    expect(parseArchive("qemu", "template: 1\nmemory: current=2048\n")).toMatchObject({ template: true, memoryBytes: 2 * GiB });
  });

  it("tells the guest type and the agent setting", () => {
    expect(backupType("a:backup/vzdump-lxc-1-x.tar")).toBe("lxc");
    expect(backupType("pbs:backup/vm/103/2026-01-01T02:00:00Z")).toBe("qemu");
    expect(backupType("a:backup/other.img")).toBeNull();
    expect([agentEnabled("1"), agentEnabled("1,fstrim=1"), agentEnabled("enabled=1"), agentEnabled("0"), agentEnabled(undefined)]).toEqual([true, true, true, false, false]);
  });

  it("keeps a margin of space and memory", () => {
    expect(spaceNeeded(10 * GiB)).toBe(12 * GiB);
    expect(memoryFits(4 * GiB, 11 * GiB, 64 * GiB)).toBe(true);
    expect(memoryFits(4 * GiB, 10 * GiB, 64 * GiB)).toBe(false);
  });

  it("takes the backup's tags off the temporary guest before it is started", () => {
    const ctx = { vmid: 104, storage: "s" };
    for (const type of ["qemu", "lxc"] as const) {
      const config = { ...(type === "lxc" ? { rootfs: "s:vm-104-disk-0" } : {}), cores: 1, tags: "media" };
      expect(sanitise(type, config, ctx)).toMatchObject({ ok: true, remove: ["tags"] });
      expect(startBlocker(type, config, [], ctx)).toBe("tags is still in its config");
    }
  });

  it("caps a container's cores, unset meaning all of them, and blocks a pending change", () => {
    const config = { rootfs: "s:vm-104-disk-0", hostname: "x" };
    const ctx = { vmid: 104, storage: "s" };
    expect(sanitise("lxc", config, ctx)).toEqual({ ok: true, remove: [], set: { onboot: 0, cores: 2 } });
    expect(startBlocker("lxc", config, [], ctx)).toMatch(/cores/);
    expect(startBlocker("lxc", { ...config, cores: 2 }, [{ key: "net0", delete: 1 }], ctx)).toMatch(/pending/);
    expect(startBlocker("lxc", { ...config, cores: 2 }, [{ key: "cores" }], ctx)).toBeNull();
  });
});

describe("parseArchive with a hostile line", () => {
  it("reads a 100 kB line with a carriage return at once", () => {
    const cpu = cpuTimer();
    parseArchive("qemu", `name:${" ".repeat(100_000)}x\ry\nmemory: 1024\n`);
    expect(cpu()).toBeLessThan(500);
  });
});
