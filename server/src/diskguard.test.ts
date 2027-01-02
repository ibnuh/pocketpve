import { describe, expect, it } from "vitest";
import { diskRefusal, foreignDiskRefusal, haGroupRefusal, destroyedDisks } from "./diskguard.ts";
import type { Pve } from "./pve.ts";

const at = (type: string, op: string) => ["nodes", "pve", type, "105", op];
const fake = (pending: object | Error, current: object = pending instanceof Error ? {} : pending) => {
  const asked: string[] = [];
  const pve = {
    request: async (_m: string, path: string) => {
      asked.push(path);
      if (pending instanceof Error) throw pending;
      return { status: 200, data: path.endsWith("current=1") ? current : pending };
    },
  } as unknown as Pve;
  return { pve, asked };
};

describe("destroyedDisks", () => {
  it("names the keys whose volumes go", () => {
    expect(destroyedDisks("POST", at("qemu", "move_disk"), { disk: "scsi1", storage: "x", delete: "1" })).toEqual(["scsi1"]);
    expect(destroyedDisks("POST", at("lxc", "move_volume"), { volume: "mp0", storage: "x", delete: "yes" })).toEqual(["mp0"]);
    expect(destroyedDisks("PUT", at("qemu", "config"), { delete: "unused0,net1 unused2" })).toEqual(["unused0", "unused2"]);
    expect(destroyedDisks("POST", at("qemu", "config"), { delete: "scsi1", force: "1" })).toEqual(["scsi1"]);
    expect(destroyedDisks("PUT", at("qemu", "unlink"), { idlist: "scsi1,unused0" })).toEqual(["scsi1", "unused0"]);
    // PVE's other name for ide2.
    expect(destroyedDisks("PUT", at("qemu", "unlink"), { idlist: "cdrom", force: "1" })).toEqual(["ide2"]);
    expect(destroyedDisks("PUT", at("qemu", "config"), { delete: "cdrom", force: "1" })).toEqual(["ide2"]);
  });

  it("leaves everything else alone", () => {
    expect(destroyedDisks("POST", at("qemu", "move_disk"), { disk: "scsi1", storage: "x" })).toEqual([]);
    expect(destroyedDisks("POST", at("qemu", "move_disk"), { disk: "scsi1", storage: "x", delete: "0" })).toEqual([]);
    expect(destroyedDisks("PUT", at("qemu", "config"), { delete: "scsi1,net0" })).toEqual([]);
    expect(destroyedDisks("PUT", at("qemu", "resize"), { disk: "scsi1" })).toEqual([]);
  });
});

describe("diskRefusal", () => {
  const move = { disk: "scsi1", storage: "x", delete: "1" };
  const run = (pve: Pve, ids = [103]) => diskRefusal(pve, ids, "POST", at("qemu", "move_disk"), move);

  it("refuses a protected guest's volume attached to another guest", async () => {
    expect(await run(fake({ scsi1: "local-lvm:vm-103-disk-0,size=8G" }).pve)).toMatch(/protected/);
    expect(await run(fake({ scsi1: "iothread=1,file=local:103/vm-103-disk-0.qcow2" }).pve)).toMatch(/protected/);
    // Only the running configuration still has it.
    expect(await run(fake({}, { scsi1: "local-lvm:vm-103-disk-0" }).pve)).toMatch(/protected/);
  });

  it("allows the guest's own, and asks nothing when nothing is protected", async () => {
    expect(await run(fake({ scsi1: "local-lvm:vm-105-disk-1" }).pve)).toBeNull();
    const none = fake({ scsi1: "local-lvm:vm-103-disk-0" });
    expect(await run(none.pve, [])).toBeNull();
    expect(none.asked).toEqual([]);
  });

  it("looks up a copy and a move to another guest too", async () => {
    const moves: Record<string, string>[] = [{ disk: "unused0", "target-vmid": "106" }, { disk: "unused0", storage: "x" }, { disk: "unused0", storage: "x", delete: "0" }];
    for (const params of moves) {
      const run = (volume: string) => diskRefusal(fake({ unused0: volume }).pve, [103], "POST", at("qemu", "move_disk"), params);
      expect(await run("local-lvm:vm-103-disk-0")).toMatch(/protected/);
      expect(await run("local-lvm:vm-105-disk-0")).toBeNull();
    }
    const none = fake({});
    expect(await diskRefusal(none.pve, [], "POST", at("qemu", "move_disk"), { disk: "scsi1", storage: "x" })).toBeNull();
    expect(none.asked).toEqual([]);
  });

  it("looks up a resize, and for a limited token whose disk it is", async () => {
    const resize = (volume: string) => diskRefusal(fake({ scsi1: volume }).pve, [103], "PUT", at("qemu", "resize"), { disk: "scsi1", size: "+1G" });
    expect(await resize("local-lvm:vm-103-disk-0")).toMatch(/protected/);
    expect(await resize("local-lvm:vm-105-disk-0")).toBeNull();
    const foreign = (volume: string) => foreignDiskRefusal(fake({ scsi1: volume }).pve, (id) => id === 105, "POST", at("qemu", "move_disk"), move);
    expect(await foreign("local-lvm:vm-107-disk-0")).toMatch(/may not use guest 107/);
    expect(await foreign("local-lvm:vm-105-disk-0")).toBeNull();
    expect(await foreignDiskRefusal(fake(new Error("timeout")).pve, () => true, "POST", at("qemu", "move_disk"), move)).toMatch(/could not check/);
  });

  it("looks up every disk of a guest that is rolled back or made a template", async () => {
    const cfg = (volume: string) => ({ name: "x", scsi0: "local-lvm:vm-105-disk-0,size=8G", scsi1: volume, unused0: "local-lvm:vm-103-disk-7" });
    for (const [path, lookups] of [
      ["snapshot/before/rollback", ["nodes/pve/qemu/105/snapshot/before/config"]],
      ["template", ["nodes/pve/qemu/105/config", "nodes/pve/qemu/105/config?current=1"]],
    ] as const) {
      const segments = ["nodes", "pve", "qemu", "105", ...path.split("/")];
      const other = fake(cfg("local-lvm:vm-103-disk-0"));
      expect(await diskRefusal(other.pve, [103], "POST", segments, {})).toMatch(/scsi1 is a protected/);
      expect(other.asked).toEqual(lookups);
      expect(await diskRefusal(fake(cfg("local-lvm:vm-105-disk-1")).pve, [103], "POST", segments, {})).toBeNull();
      expect(await diskRefusal(fake(new Error("timeout")).pve, [103], "POST", segments, {})).toMatch(/could not check/);
      expect(await foreignDiskRefusal(fake(cfg("local-lvm:vm-107-disk-0")).pve, (id) => id === 105, "POST", segments, {})).toMatch(/may not use guest 107/);
    }
    // Taking or deleting a snapshot leaves the content alone.
    const quiet = fake(cfg("local-lvm:vm-103-disk-0"));
    expect(await diskRefusal(quiet.pve, [103], "DELETE", ["nodes", "pve", "qemu", "105", "snapshot", "before"], {})).toBeNull();
    expect(await diskRefusal(quiet.pve, [103], "POST", ["nodes", "pve", "qemu", "105", "snapshot"], { snapname: "b" })).toBeNull();
    expect(quiet.asked).toEqual([]);
  });

  it("lets a linked clone be rolled back: its volume names the template, which stays as it is", async () => {
    const back = ["nodes", "pve", "qemu", "105", "snapshot", "before", "rollback"];
    for (const volume of ["local-lvm:base-103-disk-0/vm-105-disk-0", "local:103/base-103-disk-0.qcow2/105/vm-105-disk-0.qcow2", "zfs:basevol-103-disk-0/subvol-105-disk-0"])
      expect(await diskRefusal(fake({ scsi0: `${volume},size=8G` }).pve, [103], "POST", back, {}), volume).toBeNull();
    // A clone of the protected guest's own, attached here.
    expect(await diskRefusal(fake({ scsi0: "local-lvm:base-107-disk-0/vm-103-disk-0" }).pve, [103], "POST", back, {})).toMatch(/protected/);
    // The template's volume itself.
    expect(await diskRefusal(fake({ scsi0: "local-lvm:base-103-disk-0" }).pve, [103], "POST", back, {})).toMatch(/protected/);
  });

  it("refuses when it cannot look", async () => {
    expect(await run(fake(new Error("timeout")).pve)).toMatch(/could not check/);
  });
});

describe("haGroupRefusal", () => {
  const group = ["cluster", "ha", "groups", "g1"];
  const holding = (resources: unknown) => {
    const asked: string[] = [];
    const pve = {
      request: async (_m: string, path: string) => {
        asked.push(path);
        if (resources instanceof Error) throw resources;
        return { status: 200, data: resources };
      },
    } as unknown as Pve;
    return { pve, asked };
  };

  it("refuses changing or deleting a group that a protected guest is in", async () => {
    for (const method of ["PUT", "DELETE"]) {
      expect(await haGroupRefusal(holding([{ sid: "ct:103", group: "g1" }]).pve, [103], method, group)).toMatch(/protected/);
      expect(await haGroupRefusal(holding([{ sid: "vm:103", group: "g2" }, { sid: "vm:104", group: "g1" }, { sid: "vm:103" }]).pve, [103], method, group)).toBeNull();
    }
  });

  it("refuses when it cannot look, and asks nothing otherwise", async () => {
    expect(await haGroupRefusal(holding(new Error("timeout")).pve, [103], "PUT", group)).toMatch(/could not check/);
    expect(await haGroupRefusal(holding(null).pve, [103], "DELETE", group)).toMatch(/could not check/);
    const quiet = holding([]);
    expect(await haGroupRefusal(quiet.pve, [], "PUT", group)).toBeNull();
    expect(await haGroupRefusal(quiet.pve, [103], "POST", ["cluster", "ha", "groups"])).toBeNull();
    expect(await haGroupRefusal(quiet.pve, [103], "PUT", ["cluster", "ha", "rules", "g1"])).toBeNull();
    expect(quiet.asked).toEqual([]);
  });
});
