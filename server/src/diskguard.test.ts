import { describe, expect, it } from "vitest";
import { destroyedDisks, diskRefusal } from "./diskguard.ts";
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

  it("refuses when it cannot look", async () => {
    expect(await run(fake(new Error("timeout")).pve)).toMatch(/could not check/);
  });
});
