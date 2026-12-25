import { describeTask } from "./tasks.ts";
import { describe, expect, it } from "vitest";
import { outcomeLabel, taskInfo, taskOutcome, taskTitle, taskUser } from "./task-names.ts";
import { isUpid, parseUpid } from "./tasks.ts";

const guests = [
  { vmid: 106, type: "qemu" as const, name: "atlas" },
  { vmid: 9000, type: "lxc" as const, name: "pocketpve-test" },
  { vmid: 120, type: "lxc" as const, name: "  " },
];

describe("taskTitle", () => {
  it("names the guest when it is known", () => {
    expect(taskTitle({ type: "qmstart", id: "106" }, guests)).toBe("Start atlas");
    expect(taskTitle({ type: "vzshutdown", id: "9000" }, guests)).toBe("Shutdown pocketpve-test");
    expect(taskTitle({ type: "vzdump", id: "9000" }, guests)).toBe("Backup pocketpve-test");
    expect(taskTitle({ type: "vncproxy", id: "106" }, guests)).toBe("Console atlas");
    expect(taskTitle({ type: "qmdelsnapshot", id: "106" }, guests)).toBe("Delete snapshot of atlas");
  });
  it("falls back to kind + vmid", () => {
    expect(taskTitle({ type: "qmshutdown", id: "117" }, guests)).toBe("Shutdown VM 117");
    expect(taskTitle({ type: "vzdestroy", id: "555" })).toBe("Destroy CT 555");
    expect(taskTitle({ type: "vzdump", id: "555" }, guests)).toBe("Backup Guest 555");
    expect(taskTitle({ type: "vzstart", id: "120" }, guests)).toBe("Start CT 120");
  });
  it("covers every lifecycle type for VMs and CTs", () => {
    const vm = ["qmstart", "qmstop", "qmshutdown", "qmreboot", "qmreset", "qmsuspend", "qmresume", "qmsnapshot", "qmrollback", "qmdelsnapshot", "qmcreate", "qmdestroy", "qmclone", "qmmigrate", "qmrestore", "qmconfig", "qmtemplate"];
    const ct = ["vzstart", "vzstop", "vzshutdown", "vzreboot", "vzsnapshot", "vzrollback", "vzdelsnapshot", "vzcreate", "vzdestroy", "vzclone", "vzmigrate", "vzrestore"];
    for (const type of vm) {
      const info = taskInfo({ type, id: "117" });
      expect(info.known, type).toBe(true);
      expect(info.title, type).toMatch(/ VM 117$/);
    }
    for (const type of ct) {
      const info = taskInfo({ type, id: "117" });
      expect(info.known, type).toBe(true);
      expect(info.title, type).toMatch(/ CT 117$/);
    }
  });
  it("handles tasks without a guest", () => {
    expect(taskTitle({ type: "vzdump", id: "" })).toBe("Backup job");
    expect(taskTitle({ type: "vncshell", id: "" })).toBe("Node shell");
    expect(taskTitle({ type: "spiceproxy" })).toBe("SPICE console");
    expect(taskTitle({ type: "startall" })).toBe("Start all guests");
    expect(taskTitle({ type: "stopall", id: "" })).toBe("Stop all guests");
    expect(taskTitle({ type: "aptupdate" })).toBe("Update package database");
  });
  it("names services, volumes and storage targets", () => {
    expect(taskTitle({ type: "srvrestart", id: "pveproxy" })).toBe("Restart service pveproxy");
    expect(taskTitle({ type: "srvstart", id: "chrony" })).toBe("Start service chrony");
    expect(taskTitle({ type: "srvstop", id: "chrony" })).toBe("Stop service chrony");
    expect(taskTitle({ type: "srvreload", id: "networking" })).toBe("Reload service networking");
    expect(taskTitle({ type: "imgdel", id: "local:backup/vzdump-lxc-9000-2026_11_20-10_00_00.tar.zst" })).toBe(
      "Erase vzdump-lxc-9000-2026_11_20-10_00_00.tar.zst",
    );
    expect(taskTitle({ type: "imgdel" })).toBe("Erase data");
    expect(taskTitle({ type: "imgdel", id: "9000@local" }, guests)).toBe("Erase data of pocketpve-test on local");
    expect(taskTitle({ type: "imgdel", id: "555@local" }, guests)).toBe("Erase data of Guest 555 on local");
    expect(taskTitle({ type: "imgcopy" })).toBe("Copy data");
    expect(taskTitle({ type: "download", id: "debian-13.iso" })).toBe("Download debian-13.iso");
    expect(taskTitle({ type: "ociregistrypull", id: "alpine_latest.tar" })).toBe("Pull OCI image alpine_latest.tar");
    expect(taskTitle({ type: "upload" })).toBe("Upload");
    expect(taskTitle({ type: "zfscreate", id: "tank" })).toBe("Create ZFS pool tank");
    expect(taskTitle({ type: "lvmthinremove", id: "data" })).toBe("Remove LVM thin pool data");
    expect(taskTitle({ type: "lvmcreate", id: "vg1" })).toBe("Create LVM volume group vg1");
    expect(taskTitle({ type: "wipedisk", id: "sdb" })).toBe("Wipe disk sdb");
  });
  it("has a readable fallback for unknown types", () => {
    expect(taskInfo({ type: "some_new-task", id: "abc" })).toMatchObject({ title: "Some new task abc", known: false });
    expect(taskTitle({ type: "" })).toBe("Task");
  });
  it("links to the guest only when it exists", () => {
    expect(taskInfo({ type: "vzstart", id: "9000" }, guests)).toMatchObject({ vmid: 9000, guestLabel: "CT 9000", guestPath: "/guests/lxc/9000" });
    const gone = taskInfo({ type: "vzstart", id: "555" }, guests);
    expect(gone.vmid).toBe(555);
    expect(gone.guestPath).toBeUndefined();
    // A vmid that changed kind since the task ran is still resolved.
    expect(taskInfo({ type: "qmstart", id: "9000" }, guests)).toMatchObject({ title: "Start pocketpve-test", guestPath: "/guests/lxc/9000" });
  });
});

describe("taskOutcome", () => {
  it("classifies list status / exitstatus", () => {
    expect(taskOutcome(undefined)).toBe("running");
    expect(taskOutcome("")).toBe("running");
    expect(taskOutcome("RUNNING")).toBe("running");
    expect(outcomeLabel("RUNNING")).toBe("Running");
    expect(taskOutcome("OK")).toBe("ok");
    expect(taskOutcome("WARNINGS: 3")).toBe("warning");
    expect(taskOutcome("job errors")).toBe("error");
    expect(taskOutcome("command 'x' failed: exit code 1")).toBe("error");
  });
  it("labels it in words", () => {
    expect(outcomeLabel(undefined)).toBe("Running");
    expect(outcomeLabel("OK")).toBe("OK");
    expect(outcomeLabel("WARNINGS: 1")).toBe("1 warning");
    expect(outcomeLabel("WARNINGS: 12")).toBe("12 warnings");
    expect(outcomeLabel("job errors")).toBe("job errors");
  });
});

describe("taskUser", () => {
  it("joins the token id like the UPID does", () => {
    expect(taskUser({ user: "root@pam", tokenid: "pocketpve" })).toBe("root@pam!pocketpve");
    expect(taskUser({ user: "root@pam!pocketpve", tokenid: "pocketpve" })).toBe("root@pam!pocketpve");
    expect(taskUser({ user: "root@pam" })).toBe("root@pam");
    expect(taskUser({})).toBe("");
  });
});

describe("parseUpid", () => {
  it("parses a guest task", () => {
    expect(parseUpid("UPID:proxmox:00013286:011C4769:6AFF287D:vzcreate:9000:root@pam:")).toEqual({
      node: "proxmox",
      pid: 0x13286,
      pstart: 0x11c4769,
      starttime: 0x6aff287d,
      type: "vzcreate",
      id: "9000",
      user: "root@pam",
    });
  });
  it("rejects anything that is not a UPID", () => {
    expect(parseUpid("")).toBeUndefined();
    expect(parseUpid("hello")).toBeUndefined();
    expect(parseUpid("UPID:proxmox:1:2")).toBeUndefined();
    expect(parseUpid("UPID::0001:0002:0003::9000:root@pam:")).toBeUndefined();
    expect(parseUpid("XPID:proxmox:00013286:011C4769:6AFF287D:vzcreate:9000:root@pam:")).toBeUndefined();
    expect(isUpid("UPID:proxmox:00013286:011C4769:6AFF287D:vzcreate:9000:root@pam:")).toBe(true);
    expect(isUpid(null)).toBe(false);
  });
});

describe("describeTask (Home, the task pill)", () => {
  it.each([
    ["vzmigrate", "104", "Migrate CT 104"],
    ["qmtemplate", "106", "Convert to template VM 106"],
    ["wipedisk", "sdb", "Wipe disk sdb"],
  ])("names %s as the Tasks page does", (type, id, title) => {
    expect(describeTask(type, id)).toBe(title);
  });
});
