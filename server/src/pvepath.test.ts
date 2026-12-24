import { describe, expect, it } from "vitest";
import { encodePvePath, guardDecision, isOutboundRead, mergeParams, parsePvePath, pathVolid, toForm, volumeOwners, backupJobRefusal, haRuleRefusal } from "./pvepath.ts";

describe("parsePvePath", () => {
  it("allows hand-copied file names in storage content volume segments only", () => {
    expect(parsePvePath("nodes/pve/storage/local/content/local:iso/Debian%20(1).iso")).toEqual([
      "nodes", "pve", "storage", "local", "content", "local:iso", "Debian (1).iso",
    ]);
    expect(parsePvePath("nodes/pve/qemu/Debian%20(1)")).toBeNull();
    expect(parsePvePath("nodes/pve/storage/local/content/local:iso/a%2Fb.iso")).toBeNull();
    expect(parsePvePath("nodes/pve/storage/local/content/local:iso/a%0Ab.iso")).toBeNull();
    expect(parsePvePath("nodes/pve/storage/local/content/local:iso/..")).toBeNull();
  });
  it("accepts ordinary API paths", () => {
    expect(parsePvePath("version")).toEqual(["version"]);
    expect(parsePvePath("nodes/proxmox/qemu/103/status/current")).toEqual(["nodes", "proxmox", "qemu", "103", "status", "current"]);
    expect(parsePvePath("nodes/pve/storage/local-lvm/content")).toHaveLength(5);
  });

  it("decodes an encoded UPID once and re-encodes it for PVE", () => {
    const upid = "UPID:proxmox:0012AB34:0A1B2C3D:691E5F00:vzdump:103:root@pam!pocketpve:";
    const segments = parsePvePath(`nodes/proxmox/tasks/${encodeURIComponent(upid)}/log`);
    expect(segments?.[3]).toBe(upid);
    expect(encodePvePath(segments!)).toBe(`nodes/proxmox/tasks/${encodeURIComponent(upid)}/log`);
    expect(parsePvePath(`nodes/proxmox/tasks/${upid}/log`)?.[3]).toBe(upid);
  });

  it.each([
    ["empty", ""],
    ["dot-dot", "nodes/../access/users"],
    ["encoded dot-dot", "nodes/%2e%2e/access"],
    ["single dot", "nodes/./x"],
    ["encoded slash", "nodes/a%2Fb"],
    ["double-encoded slash", "nodes/a%252Fb"],
    ["double-encoded dots", "nodes/%252e%252e/x"],
    ["backslash", "nodes/a%5Cb"],
    ["leading slash", "/version"],
    ["double slash", "nodes//x"],
    ["trailing slash", "version/"],
    ["absolute URL", "https://evil.example/x"],
    ["scheme-relative", "//evil.example/x"],
    ["query injection", "version%3Fa=1"],
    ["fragment", "version%23x"],
    ["space", "nodes/a%20b"],
    ["newline", "nodes/a%0Ab"],
    ["nul", "nodes/a%00b"],
    ["bad escape", "nodes/%zz"],
    ["percent", "nodes/100%25"],
  ])("rejects %s", (_name, path) => {
    expect(parsePvePath(path)).toBeNull();
  });
});

describe("toForm", () => {
  it("encodes scalars, booleans and drops null/undefined", () => {
    expect(toForm({ a: "x y", b: 2, on: true, off: false, n: null, u: undefined })).toBe("a=x+y&b=2&on=1&off=0");
  });
  it("escapes reserved characters", () => {
    expect(toForm({ net0: "virtio,bridge=vmbr0", d: "a&b=c" })).toBe("net0=virtio%2Cbridge%3Dvmbr0&d=a%26b%3Dc");
  });
  it("joins arrays of scalars with commas", () => {
    expect(toForm({ vms: [100, 101] })).toBe("vms=100%2C101");
  });
  it("treats no body as an empty form", () => {
    expect(toForm(undefined)).toBe("");
    expect(toForm(null)).toBe("");
    expect(toForm({})).toBe("");
  });
  it("refuses non-objects and nested values", () => {
    expect(() => toForm("x")).toThrow();
    expect(() => toForm([1])).toThrow();
    expect(() => toForm({ a: { b: 1 } })).toThrow();
  });
});

describe("guardDecision", () => {
  const base: { readOnly: boolean; protectedVmids: number[]; allowAccessWrites?: boolean } = { readOnly: false, protectedVmids: [103] };
  const check = (method: string, path: string, body?: unknown, over: Partial<typeof base> = {}) =>
    guardDecision({ ...base, ...over, method, segments: path.split("/"), body });

  it("never blocks GET", () => {
    expect(check("GET", "nodes/proxmox/qemu/103/status/current")).toBeNull();
    expect(check("GET", "nodes/proxmox/qemu/103/config", undefined, { readOnly: true })).toBeNull();
  });

  it("read-only refuses every non-GET", () => {
    for (const method of ["POST", "PUT", "DELETE", "post"]) {
      expect(check(method, "nodes/proxmox/qemu/100/status/start", undefined, { readOnly: true })).toMatch(/read-only/);
      expect(check(method, "cluster/backup", undefined, { readOnly: true, protectedVmids: [] })).toMatch(/read-only/);
    }
    expect(check("POST", "nodes/proxmox/qemu/103/snapshot", undefined, { readOnly: true })).toMatch(/read-only/);
  });

  it.each([
    ["POST", "nodes/proxmox/qemu/103/status/stop"],
    ["POST", "nodes/proxmox/qemu/103/status/shutdown"],
    ["POST", "nodes/proxmox/qemu/103/status/reboot"],
    ["POST", "nodes/proxmox/qemu/103/status/reset"],
    ["POST", "nodes/proxmox/qemu/103/status/suspend"],
    ["POST", "nodes/proxmox/qemu/103/status/start"],
    ["PUT", "nodes/proxmox/qemu/103/config"],
    ["POST", "nodes/proxmox/qemu/103/config"],
    ["DELETE", "nodes/proxmox/qemu/103"],
    ["POST", "nodes/proxmox/qemu/103/migrate"],
    ["POST", "nodes/proxmox/qemu/103/clone"],
    ["POST", "nodes/proxmox/qemu/103/snapshot/before/rollback"],
    ["DELETE", "nodes/proxmox/qemu/103/snapshot/before"],
    ["PUT", "nodes/proxmox/qemu/103/snapshot/before/config"],
    ["PUT", "nodes/proxmox/qemu/103/snapshot"],
    ["DELETE", "nodes/proxmox/qemu/103/termproxy"],
    ["POST", "nodes/proxmox/lxc/103/status/stop"],
    ["POST", "nodes/proxmox/lxc/103/migrate"],
    ["POST", "nodes/pve2/qemu/103/migrate"],
    ["POST", "nodes/other/qemu/103/status/stop"],
    ["POST", "nodes/proxmox/qemu/0103/status/stop"],
    ["POST", "nodes/proxmox/qemu/103.0/status/stop"],
    ["POST", "nodes/proxmox/qemu/+103/status/stop"],
    ["POST", "nodes/proxmox/qemu/1e2/status/stop"],
    ["POST", "nodes/proxmox/qemu/abc/status/stop"],
    ["POST", "NODES/proxmox/QEMU/103/status/stop"],
    ["post", "nodes/proxmox/qemu/103/status/stop"],
  ])("refuses %s %s on a protected guest", (method, path) => {
    expect(check(method, path)).toMatch(/protected/);
  });

  it("guards migration: protected guests are refused whatever the body, others pass, the precheck is a read", () => {
    const live = { target: "pve2", online: 1, "with-local-disks": 1, targetstorage: "local-lvm" };
    const restart = { target: "pve2", restart: 1, timeout: 180, "target-storage": "local-lvm" };
    expect(check("POST", "nodes/proxmox/qemu/103/migrate", live)).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc/103/migrate", restart)).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu/104/migrate", live)).toBeNull();
    expect(check("POST", "nodes/proxmox/lxc/104/migrate", restart)).toBeNull();
    expect(check("GET", "nodes/proxmox/qemu/103/migrate")).toBeNull();
    expect(check("GET", "nodes/proxmox/lxc/103/migrate")).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu/104/migrate", live, { readOnly: true })).toMatch(/read-only/);
    // HA-managed: PVE turns the request into an HA migration; the HA path is guarded too.
    expect(check("POST", "cluster/ha/resources/vm:103/migrate", { node: "pve2" })).toMatch(/HA|protected/);
  });

  it("allows snapshot creation and consoles on a protected guest", () => {
    expect(check("POST", "nodes/proxmox/qemu/103/snapshot")).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu/103/termproxy")).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu/103/vncproxy")).toBeNull();
    expect(check("POST", "nodes/proxmox/lxc/103/termproxy")).toBeNull();
  });

  it("leaves other guests and unrelated paths alone", () => {
    expect(check("POST", "nodes/proxmox/qemu/104/status/stop")).toBeNull();
    expect(check("POST", "nodes/proxmox/lxc/1030/status/stop")).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu", { vmid: 104 })).toBeNull();
    expect(check("POST", "nodes/proxmox/startall")).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu/103/status/stop", undefined, { protectedVmids: [] })).toBeNull();
  });

  it("refuses bulk stop/suspend/migrate that would hit a protected guest", () => {
    expect(check("POST", "nodes/proxmox/stopall")).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/stopall", {})).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/stopall", { vms: "100,103" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/suspendall", { vms: [103] })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/migrateall", { target: "b" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/stopall", { vms: "junk" })).toMatch(/protected/);
    expect(check("POST", "cluster/bulk-action/guest/shutdown", { vms: "103" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/stopall", { vms: "100,101" })).toBeNull();
    expect(check("POST", "cluster/bulk-action/guest/start", {})).toBeNull();
    // A list that names no guest, on every bulk path.
    const paths = [
      ...["stopall", "suspendall", "migrateall"].map((a) => `nodes/proxmox/${a}`),
      ...["shutdown", "suspend", "migrate"].map((a) => `cluster/bulk-action/guest/${a}`),
    ];
    for (const path of paths) for (const vms of [",", " ", ";,; ", [], [""]]) expect(check("POST", path, { vms })).toMatch(/protected/);
    // Anything but plain digits is not an id.
    for (const vms of ["100,0x67", "1e2", "+100", "100.0", "100\u0000103"]) expect(check("POST", "nodes/proxmox/stopall", { vms })).toMatch(/protected/);
  });

  it("refuses the batch endpoint always: it could smuggle any call past the guard", () => {
    expect(check("POST", "nodes/proxmox/execute", { commands: "[]" })).toMatch(/execute/);
    expect(check("POST", "nodes/proxmox/execute", undefined, { protectedVmids: [] })).toMatch(/execute/);
    expect(check("POST", "nodes/proxmox/execute", undefined, { protectedVmids: [], allowAccessWrites: true })).toMatch(/execute/);
  });

  const REPORTS = [
    "ping", "info", "get-fsinfo", "get-host-name", "get-memory-block-info", "get-memory-blocks", "get-osinfo",
    "get-time", "get-timezone", "get-users", "get-vcpus", "network-get-interfaces",
  ];
  const OTHERS = [
    "exec", "exec-status", "file-read", "file-write", "set-user-password", "fsfreeze-freeze", "fsfreeze-status",
    "fsfreeze-thaw", "fstrim", "shutdown", "suspend-disk", "suspend-hybrid", "suspend-ram", "some-new-command", "constructor",
  ];
  const settings = [103, 104].flatMap((id) => [false, true].map((readOnly) => ({ id, readOnly })));

  it("refuses the raw monitor and every guest agent command that does more than report, whatever the settings", () => {
    const refused = /Guest agent commands are not available/;
    for (const { id, readOnly } of settings)
      for (const method of ["GET", "POST", "PUT", "DELETE", "post"]) {
        const vm = `nodes/proxmox/qemu/${id}`;
        const over = { readOnly, allowAccessWrites: true };
        for (const path of [`${vm}/monitor`, `${vm}/MONITOR`, `${vm}/agent/ping/x`, ...OTHERS.map((c) => `${vm}/agent/${c}`)])
          expect(check(method, path, undefined, over), `${method} ${path}`).toMatch(refused);
        expect(check(method, `NODES/proxmox/QEMU/${id}/Agent/Exec`, undefined, over)).toMatch(refused);
        if (method === "GET") continue;
        // The command as a parameter, which PVE takes in lower case only.
        for (const command of [...OTHERS, "PING", "ping ", "ping,exec", "", undefined])
          expect(check(method, `${vm}/agent`, { command }, over), `${method} agent command=${command}`).toMatch(refused);
        expect(check(method, `${vm}/agent`, undefined, over)).toMatch(refused);
      }
    expect(check("GET", "nodes/proxmox/qemu/104/agent/file-read", undefined, { protectedVmids: [] })).toMatch(refused);
  });

  it("lets the guest agent reports and the index through", () => {
    for (const id of [103, 104]) {
      const agent = `nodes/proxmox/qemu/${id}/agent`;
      expect(check("GET", agent)).toBeNull();
      for (const command of REPORTS) expect(check("GET", `${agent}/${command}`, undefined, { readOnly: true }), command).toBeNull();
    }
    for (const command of REPORTS) {
      expect(check("POST", `nodes/proxmox/qemu/104/agent/${command}`), command).toBeNull();
      expect(check("POST", "nodes/proxmox/qemu/104/agent", { command }), command).toBeNull();
    }
    // Names are not commands: a snapshot called "monitor" or a node called "agent".
    expect(check("POST", "nodes/agent/qemu/104/snapshot/monitor/rollback")).toBeNull();
  });

  it("refuses writes under access/ unless ALLOW_ACCESS_WRITES is set", () => {
    for (const [method, path] of [
      ["POST", "access/users"],
      ["POST", "access/users/evil@pve/token/t"],
      ["PUT", "access/acl"],
      ["PUT", "access/password"],
      ["POST", "access/ticket"],
      ["DELETE", "access/users/root@pam/token/x"],
      ["POST", "Access/users"],
    ]) {
      expect(check(method!, path!, undefined, { protectedVmids: [] }), path).toMatch(/ALLOW_ACCESS_WRITES/);
      expect(check(method!, path!, undefined, { protectedVmids: [], allowAccessWrites: true }), path).toBeNull();
    }
    expect(check("GET", "access/users", undefined, { protectedVmids: [] })).toBeNull();
  });

  it("refuses creating (or restoring over) a protected guest", () => {
    expect(check("POST", "nodes/proxmox/qemu", { vmid: "103", archive: "x", force: 1 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc", { vmid: 103, ostemplate: "x", force: 1 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc", { vmid: "0103" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu")).toMatch(/protected/); // no vmid: fail closed
    expect(check("POST", "nodes/proxmox/lxc", { vmid: 104 })).toBeNull();
  });

  it("allows cloning a protected guest (a read-only source) into a new, unprotected id only", () => {
    for (const t of ["qemu", "lxc"]) {
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: 9004, full: 1, storage: "local-lvm" })).toBeNull();
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: "9004", name: "copy", hostname: "copy" })).toBeNull();
      // No target, a protected target, an unreadable or a list of targets: refused (fail closed).
      expect(check("POST", `nodes/proxmox/${t}/103/clone`)).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: 103 })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: "x" })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: "9004,9005" })).toMatch(/protected/);
      // Only POST …/clone is exempt; other writes on the protected source stay refused.
      expect(check("PUT", `nodes/proxmox/${t}/103/clone`, { newid: 9004 })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/103/clone/x`, { newid: 9004 })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/103/template`)).toMatch(/protected/);
      // Any source: the new id must not be a protected guest.
      expect(check("POST", `nodes/proxmox/${t}/104/clone`, { newid: 103 })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/104/clone`, { newid: "0103" })).toMatch(/protected/);
      expect(check("POST", `nodes/proxmox/${t}/104/clone`, { newid: 9005, full: 0 })).toBeNull();
      // Without protected guests nothing is checked; read-only refuses every clone.
      expect(check("POST", `nodes/proxmox/${t}/104/clone`, undefined, { protectedVmids: [] })).toBeNull();
      expect(check("POST", `nodes/proxmox/${t}/104/clone`, { newid: 9005 }, { readOnly: true })).toMatch(/read-only/);
      expect(check("POST", `nodes/proxmox/${t}/103/clone`, { newid: 9005 }, { readOnly: true, protectedVmids: [] })).toMatch(/read-only/);
    }
  });

  it("allows creating a guest with a new id from the wizards, never over or with a protected guest's disk", () => {
    const ct = {
      vmid: 9002,
      ostemplate: "local:vztmpl/alpine-3.22-default_20250617_amd64.tar.xz",
      hostname: "ct-9002",
      password: "x".repeat(8),
      "ssh-public-keys": "ssh-ed25519 AAAA test",
      unprivileged: 1,
      features: "nesting=1",
      cores: 1,
      memory: 512,
      swap: 512,
      rootfs: "local-lvm:1",
      net0: "name=eth0,bridge=vmbr0,ip=dhcp,ip6=auto,firewall=1",
      start: 1,
    };
    const vm = {
      vmid: 9003,
      name: "vm-9003",
      ostype: "l26",
      bios: "ovmf",
      efidisk0: "local-lvm:1,efitype=4m,pre-enrolled-keys=1",
      machine: "q35",
      cores: 2,
      memory: 2048,
      scsihw: "virtio-scsi-single",
      scsi0: "local-lvm:8,iothread=1",
      ide2: "local:iso/debian-13.iso,media=cdrom",
      net0: "virtio,bridge=vmbr0,firewall=1",
      agent: "enabled=1",
      boot: "order=scsi0;ide2;net0",
    };
    expect(check("POST", "nodes/proxmox/lxc", ct)).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu", vm)).toBeNull();
    expect(check("POST", "nodes/proxmox/lxc", { ...ct, vmid: 103 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu", { ...vm, vmid: "103" })).toMatch(/protected/);
    // A new guest must not be given a protected guest's disk.
    expect(check("POST", "nodes/proxmox/qemu", { ...vm, scsi1: "local-lvm:vm-103-disk-0" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc", { ...ct, rootfs: "local-lvm:subvol-103-disk-0,size=8G" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc", { ...ct, mp0: "local-lvm:vm-103-disk-1,mp=/data" })).toMatch(/protected/);
    for (const protectedVmids of [[103], []]) {
      expect(check("POST", "nodes/proxmox/lxc", ct, { readOnly: true, protectedVmids })).toMatch(/read-only/);
      expect(check("POST", "nodes/proxmox/qemu", vm, { readOnly: true, protectedVmids })).toMatch(/read-only/);
    }
  });

  it("allows restoring a protected guest's backup as a NEW guest, never over it", () => {
    const vma = "usb-backups:backup/vzdump-qemu-103-2026_11_19-02_02_02.vma.zst";
    const tar = "usb-backups:backup/vzdump-lxc-103-2026_11_19-02_07_10.tar.zst";
    const pbs = "pbs:backup/vm/103/2026-11-19T02:02:02Z";
    // As a new VMID: the archive only names the source, the protected guest is not touched.
    expect(check("POST", "nodes/proxmox/qemu", { vmid: 9001, archive: vma, storage: "local-lvm", unique: 1, start: 1 })).toBeNull();
    expect(check("POST", "nodes/proxmox/qemu", { vmid: 9001, archive: pbs })).toBeNull();
    expect(check("POST", "nodes/proxmox/lxc", { vmid: 9001, ostemplate: tar, restore: 1, storage: "local-lvm", hostname: "copy" })).toBeNull();
    // Over the protected guest itself, with or without force.
    expect(check("POST", "nodes/proxmox/qemu", { vmid: 103, archive: vma, force: 1 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu", { vmid: 103, archive: vma })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc", { vmid: "103", ostemplate: tar, restore: 1, force: 1 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu", { vmid: "103,9001", archive: vma })).toMatch(/protected/);
    // Restoring another guest's backup over the protected one is refused too.
    expect(check("POST", "nodes/proxmox/lxc", { vmid: 103, ostemplate: "local:backup/vzdump-lxc-9000-2026_11_20-02_30_17.tar.zst", restore: 1, force: 1 })).toMatch(/protected/);
    // Read-only refuses every restore, protected source or not.
    for (const body of [
      { vmid: 9001, archive: vma },
      { vmid: 9001, ostemplate: tar, restore: 1 },
      { vmid: 9000, ostemplate: "local:backup/vzdump-lxc-9000-2026_11_20-02_30_17.tar.zst", restore: 1, force: 1 },
    ])
      for (const t of ["qemu", "lxc"])
        for (const protectedVmids of [[103], []])
          expect(check("POST", `nodes/proxmox/${t}`, body, { readOnly: true, protectedVmids })).toMatch(/read-only/);
  });

  it("refuses other guests' routes that name a protected guest as target", () => {
    expect(check("POST", "nodes/proxmox/qemu/104/move_disk", { disk: "scsi0", "target-vmid": 103 })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/lxc/104/move_volume", { volume: "mp0", "target-vmid": "x" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu/104/move_disk", { disk: "scsi0", "target-vmid": 105 })).toBeNull();
    expect(check("PUT", "nodes/proxmox/qemu/104/config", { scsi5: "local-lvm:vm-103-disk-0,size=32G" })).toMatch(/protected/);
    expect(check("POST", "nodes/proxmox/qemu/104/config", { unused0: "nfs:103/vm-103-disk-1.qcow2" })).toMatch(/protected/);
    expect(check("PUT", "nodes/proxmox/lxc/104/config", { mp0: "local-zfs:subvol-103-disk-0,mp=/x" })).toMatch(/protected/);
    expect(check("PUT", "nodes/proxmox/qemu/104/config", { scsi1: "local-lvm:vm-104-disk-1", description: "copy of vm-103-disk-0" })).toBeNull();
    expect(check("POST", "nodes/proxmox/storage/local/content", { vmid: 103, filename: "vm-103-disk-9" })).toMatch(/protected/);
    expect(check("POST", "pools", { poolid: "p", newid: 103 })).toMatch(/protected/);
  });

  it("refuses putting a protected guest into a pool, or taking it out", () => {
    expect(check("PUT", "pools", { poolid: "p", vms: "104,103" })).toMatch(/protected/);
    expect(check("PUT", "pools/p", { vms: "103", delete: "1" })).toMatch(/protected/);
    expect(check("PUT", "pools/p", { vms: [103], "allow-move": "1" })).toMatch(/protected/);
    expect(check("POST", "pools", { poolid: "p", vms: "junk" })).toMatch(/protected/);
    expect(check("PUT", "pools", { poolid: "p", vms: "104,105" })).toBeNull();
    expect(check("PUT", "pools", { poolid: "p", storage: "local", comment: "x" })).toBeNull();
  });

  it("lets resource edits, grows and reverts through on unprotected guests only", () => {
    for (const t of ["qemu", "lxc"]) {
      expect(check("PUT", `nodes/proxmox/${t}/9000/config`, { cores: 2, memory: 512, cpulimit: 1.5 })).toBeNull();
      expect(check("PUT", `nodes/proxmox/${t}/9000/config`, { delete: "cpulimit,cores" })).toBeNull();
      expect(check("PUT", `nodes/proxmox/${t}/9000/config`, { revert: "memory" })).toBeNull();
      expect(check("PUT", `nodes/proxmox/${t}/9000/resize`, { disk: t === "lxc" ? "rootfs" : "scsi0", size: "+8G" })).toBeNull();
      expect(check("PUT", `nodes/proxmox/${t}/103/config`, { memory: 512 })).toMatch(/protected/);
      expect(check("PUT", `nodes/proxmox/${t}/103/config`, { revert: "memory" })).toMatch(/protected/);
      expect(check("PUT", `nodes/proxmox/${t}/103/resize`, { disk: "scsi0", size: "+8G" })).toMatch(/protected/);
    }
    expect(toForm({ disk: "rootfs", size: "+1G" })).toBe("disk=rootfs&size=%2B1G");
  });

  describe("backups", () => {
    const snap = { mode: "snapshot", remove: 0 };
    it("allows a snapshot-mode, non-pruning backup of a protected guest", () => {
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, storage: "b", ...snap })).toBeNull();
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, mode: "snapshot", remove: false })).toBeNull();
    });
    it("refuses stop/suspend mode, a missing mode, pruning or a retention override for a protected guest", () => {
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, mode: "stop", remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: "100,103", mode: "suspend", remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, mode: "snapshot" })).toMatch(/remove=0/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, mode: "snapshot", remove: 1 })).toMatch(/remove=0/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: 103, ...snap, "prune-backups": "keep-last=1" })).toMatch(/retention/);
    });
    it("treats all, pool and unreadable selections as including the protected guest", () => {
      expect(check("POST", "nodes/proxmox/vzdump", { all: 1, mode: "stop", remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { all: 1, exclude: "103", mode: "stop" })).toBeNull();
      expect(check("POST", "nodes/proxmox/vzdump", { pool: "prod", mode: "stop", remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: "x", mode: "stop", remove: 0 })).toMatch(/snapshot/);
      expect(check("POST", "nodes/proxmox/vzdump", { mode: "stop" })).toMatch(/snapshot/);
    });
    it("leaves backups of other guests alone", () => {
      expect(check("POST", "nodes/proxmox/vzdump", { vmid: "100,104", mode: "stop" })).toBeNull();
    });
    it("guards scheduled backup jobs the same way", () => {
      expect(check("POST", "cluster/backup", { vmid: 103, mode: "stop", schedule: "daily" })).toMatch(/snapshot/);
      expect(check("POST", "cluster/backup", { all: 1, schedule: "daily" })).toMatch(/snapshot/);
      expect(check("POST", "cluster/backup", { all: 1, mode: "snapshot", schedule: "daily" })).toMatch(/remove=0/);
      expect(check("POST", "cluster/backup", { all: 1, mode: "snapshot", remove: 0, schedule: "daily" })).toBeNull();
      expect(check("PUT", "cluster/backup/job1", { vmid: "100,103" })).toMatch(/snapshot/);
      expect(check("PUT", "cluster/backup/job1", { mode: "stop" })).toMatch(/snapshot/);
      expect(check("PUT", "cluster/backup/job1", { enabled: 0 })).toBeNull();
      expect(check("PUT", "cluster/backup/job1", { schedule: "sun 03:00", storage: "local", compress: "zstd" })).toBeNull();
      expect(check("PUT", "cluster/backup/job1", { vmid: "100", mode: "stop" })).toBeNull();
      expect(check("DELETE", "cluster/backup/job1")).toBeNull();
      // On an existing all-guests job these could pull the protected guest in, or reset its mode.
      expect(check("PUT", "cluster/backup/job1", { exclude: "104" })).toMatch(/snapshot/);
      expect(check("PUT", "cluster/backup/job1", { delete: "exclude" })).toMatch(/snapshot/);
      expect(check("PUT", "cluster/backup/job1", { delete: "mode" })).toMatch(/snapshot/);
      expect(check("PUT", "cluster/backup/job1", { exclude: "104", mode: "snapshot" })).toMatch(/remove=0/);
      expect(check("PUT", "cluster/backup/job1", { exclude: "104", mode: "snapshot", remove: 0 })).toBeNull();
    });
    it("never lets a job that includes a protected guest prune its backups", () => {
      // The retention itself, the storage's retention (remove=1) and turning pruning back on.
      expect(check("POST", "cluster/backup", { vmid: "103", mode: "snapshot", remove: 1 })).toMatch(/remove=0/);
      expect(check("POST", "cluster/backup", { vmid: "103", mode: "snapshot", remove: 0, "prune-backups": "keep-last=3" })).toMatch(/retention/);
      expect(check("POST", "cluster/backup", { pool: "prod", mode: "snapshot", remove: 0 })).toBeNull();
      expect(check("PUT", "cluster/backup/job1", { remove: 1 })).toMatch(/snapshot|remove=0/);
      expect(check("PUT", "cluster/backup/job1", { "prune-backups": "keep-last=3" })).toMatch(/snapshot|retention/);
      expect(check("PUT", "cluster/backup/job1", { all: 1, mode: "snapshot", remove: 0, delete: "remove" })).toMatch(/keep/);
      expect(check("PUT", "cluster/backup/job1", { all: 1, exclude: "103", mode: "stop", "prune-backups": "keep-last=3" })).toBeNull();
      // A job that leaves every protected guest out keeps its retention.
      expect(check("POST", "cluster/backup", { all: 1, exclude: "103", mode: "stop", "prune-backups": "keep-daily=7" })).toBeNull();
      expect(check("POST", "cluster/backup", { vmid: "100,104", "prune-backups": "keep-daily=7" })).toBeNull();
    });
  });

  describe("volumes", () => {
    it.each([
      "local:backup/vzdump-qemu-103-2026_11_19-02_07_10.vma.zst",
      "b:backup/vzdump-lxc-103-2026_11_19-02_07_10.tar.zst",
      "local-lvm:vm-103-disk-0",
      "local-lvm:base-103-disk-0",
      "local-zfs:subvol-103-disk-0",
      "nfs:103/vm-103-disk-0.qcow2",
      "pbs:backup/vm/103/2026-11-19T02:07:10Z",
      "pbs:backup/ct/103/2026-11-19T02:07:10Z",
    ])("never deletes or unprotects %s", (volid) => {
      const path = `nodes/proxmox/storage/s/content/${volid}`;
      expect(check("DELETE", path)).toMatch(/protected/);
      expect(check("PUT", path, { protected: 0 })).toMatch(/protected/);
      expect(check("PUT", path, { protected: false })).toMatch(/protected/);
      expect(check("PUT", path, { protected: 1 })).toBeNull();
      expect(check("PUT", path, { notes: "x" })).toBeNull();
    });
    it("leaves other guests' volumes, ISOs and templates alone", () => {
      for (const volid of ["local:backup/vzdump-qemu-104-2026_11_19-02_07_10.vma.zst", "local:iso/debian-103.iso", "local:vztmpl/x-103-y.tar.zst", "local-lvm:vm-1030-disk-0"])
        expect(check("DELETE", `nodes/proxmox/storage/s/content/${volid}`), volid).toBeNull();
    });
    it("refuses prune runs that are not limited to an unprotected guest", () => {
      expect(check("DELETE", "nodes/proxmox/storage/b/prunebackups")).toMatch(/protected/);
      expect(check("DELETE", "nodes/proxmox/storage/b/prunebackups", { vmid: 103 })).toMatch(/protected/);
      expect(check("DELETE", "nodes/proxmox/storage/b/prunebackups", { vmid: 104 })).toBeNull();
    });
  });

  describe("downloads", () => {
    const url = { url: "https://dl-cdn.alpinelinux.org/x.iso", filename: "x.iso", content: "iso" };
    const apl = { storage: "local", template: "alpine-3.22-default_20250617_amd64.tar.xz" };
    const oci = { reference: "docker.io/library/alpine:latest", filename: "alpine_latest" };
    it("refuses download-url and template downloads in read-only mode", () => {
      expect(check("POST", "nodes/proxmox/storage/local/download-url", url, { readOnly: true })).toMatch(/read-only/);
      expect(check("POST", "nodes/proxmox/aplinfo", apl, { readOnly: true })).toMatch(/read-only/);
      expect(check("POST", "nodes/proxmox/storage/local/oci-registry-pull", oci, { readOnly: true })).toMatch(/read-only/);
    });
    it("lets them through otherwise: they do not touch a guest", () => {
      expect(check("POST", "nodes/proxmox/storage/local/download-url", url)).toBeNull();
      expect(check("POST", "nodes/proxmox/aplinfo", apl)).toBeNull();
      expect(check("POST", "nodes/proxmox/storage/local/oci-registry-pull", oci)).toBeNull();
      expect(check("GET", "nodes/proxmox/query-url-metadata", { url: url.url }, { readOnly: true })).toBeNull();
    });
  });

  it("refuses HA changes to a protected guest", () => {
    expect(check("POST", "cluster/ha/resources", { sid: "vm:103", state: "stopped" })).toMatch(/HA/);
    expect(check("POST", "cluster/ha/resources", { sid: "103" })).toMatch(/HA/);
    expect(check("POST", "cluster/ha/resources", { sid: "junk" })).toMatch(/HA/);
    expect(check("PUT", "cluster/ha/resources/vm:103", { state: "stopped" })).toMatch(/HA/);
    expect(check("POST", "cluster/ha/resources/ct:103/migrate", { node: "b" })).toMatch(/HA/);
    expect(check("DELETE", "cluster/ha/resources/vm:103")).toMatch(/HA/);
    expect(check("PUT", "cluster/ha/resources/vm:104", { state: "stopped" })).toBeNull();
    expect(check("POST", "cluster/ha/resources", { sid: "ct:104" })).toBeNull();
  });

  it("refuses HA rules (PVE 9) that list a protected guest", () => {
    expect(check("POST", "cluster/ha/rules", { rule: "r1", type: "node-affinity", resources: "vm:103", nodes: "b" })).toMatch(/HA/);
    expect(check("PUT", "cluster/ha/rules/r1", { resources: "vm:104,ct:103" })).toMatch(/HA/);
    expect(check("PUT", "cluster/ha/rules/r1", { resources: "vm:104,junk" })).toMatch(/HA/);
    expect(check("POST", "cluster/ha/rules", { rule: "r1", type: "node-affinity", resources: "vm:104 ct:105", nodes: "b" })).toBeNull();
    expect(check("PUT", "cluster/ha/rules/r1", { nodes: "a,b" })).toBeNull();
  });

  it("refuses replication jobs of a protected guest", () => {
    expect(check("POST", "cluster/replication", { id: "103-0", target: "b", type: "local" })).toMatch(/Replication/);
    expect(check("POST", "cluster/replication", { target: "b", type: "local" })).toMatch(/Replication/);
    expect(check("PUT", "cluster/replication/103-0", { schedule: "*/5" })).toMatch(/Replication/);
    expect(check("DELETE", "cluster/replication/0103-1")).toMatch(/Replication/);
    expect(check("POST", "nodes/a/replication/103-0/schedule_now")).toMatch(/Replication/);
    expect(check("POST", "cluster/replication", { id: "104-0", target: "b", type: "local" })).toBeNull();
    expect(check("POST", "nodes/a/replication/104-0/schedule_now")).toBeNull();
  });

  it("refuses copying a volume under a protected guest's name", () => {
    expect(check("POST", "nodes/a/storage/local/content/local:iso/x.iso", { target: "vm-103-disk-9" })).toMatch(/protected/);
    expect(check("POST", "nodes/a/storage/local/content/local:104/vm-104-disk-0.qcow2", { target: "local:104/vm-104-disk-1.qcow2" })).toBeNull();
  });
});

describe("mergeParams", () => {
  it("merges the body and the query string", () => {
    expect({ ...(mergeParams("a=1&b=x+y", "c=%3B") as object) }).toEqual({ a: "1", b: "x y", c: ";" });
  });
  it("refuses a name sent twice, in either or both places, also when encoded differently", () => {
    expect(mergeParams("vmid=100", "vmid=103")).toMatch(/more than once/);
    expect(mergeParams("", "vmid=100&vmid=103")).toMatch(/more than once/);
    expect(mergeParams("", "vmid=100&v%6Did=103")).toMatch(/more than once/);
    expect(mergeParams("protected=1", "protected=0")).toMatch(/more than once/);
  });
  it("refuses a NUL in a name or value (PVE's multi-value separator)", () => {
    expect(mergeParams("", "vmid=100%00103")).toMatch(/NUL/);
    expect(mergeParams("a%00b=1", "")).toMatch(/NUL/);
  });
  it("cannot be tricked by __proto__", () => {
    const p = mergeParams("__proto__=1", "vmid=103") as Record<string, string>;
    expect(p.vmid).toBe("103");
    expect(Object.hasOwn(p, "__proto__")).toBe(true);
  });
});

describe("isOutboundRead", () => {
  it("names the reads that make the node connect to an address from the request", () => {
    const yes = ["nodes/a/query-url-metadata", "nodes/a/QUERY-URL-METADATA", "nodes/a/query-oci-repo-tags", "nodes/a/scan/nfs", "nodes/a/scan/cifs", "nodes/a/scan/pbs", "nodes/a/scan/iscsi", "nodes/a/scan/glusterfs", "cluster/acme/meta", "cluster/acme/tos"];
    const no = ["nodes/a/scan/lvm", "nodes/a/scan/zfs", "nodes/a/scan/usb", "cluster/acme/directories", "nodes/a/aplinfo", "version", "nodes/a/query-url-metadata/x"];
    for (const p of yes) expect([p, isOutboundRead(p.split("/"))]).toEqual([p, true]);
    for (const p of no) expect([p, isOutboundRead(p.split("/"))]).toEqual([p, false]);
  });
});

describe("guard fuzz", () => {
  // Deterministic pseudo-random inputs: every spelling of a protected id must be refused, and
  // nothing may throw.
  let seed = 12345;
  const rand = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n);
  const pick = <T,>(xs: readonly T[]): T => xs[rand(xs.length)]!;
  const protectedSpellings = ["103", "0103", "000103", " 103", "103 ", "103,100", "100,103", "100;103", "100 103", "103.0", "1e2", "0x67", "", "abc", "-103", "103\u0000"];
  it("treats every odd spelling of a guest id as protected (fail closed)", () => {
    for (let i = 0; i < 2000; i++) {
      const id = pick(protectedSpellings);
      const method = pick(["POST", "PUT", "DELETE", "post", "Delete"]);
      const caseIt = (s: string) => (rand(2) ? s.toUpperCase() : s);
      const path = pick([
        `nodes/a/${caseIt("qemu")}/${id}/status/stop`,
        `nodes/a/${caseIt("lxc")}/${id}/config`,
        `nodes/a/qemu/${id}`,
      ]);
      const segments = path.split("/");
      if (segments.some((s) => s === "")) continue; // parsePvePath refuses empty segments first
      expect([method, path, guardDecision({ method, segments, readOnly: false, protectedVmids: [103] })]).not.toEqual([method, path, null]);
    }
  });
  it("refuses every id parameter that could name the protected guest", () => {
    for (let i = 0; i < 2000; i++) {
      const v = pick([...protectedSpellings.filter((s) => s !== "" && s !== "abc"), ["100", 103], [103]]);
      const key = pick(["vmid", "newid", "target-vmid"]);
      const r = guardDecision({ method: "POST", segments: ["nodes", "a", "qemu", "100", "clone"], body: { newid: "200", [key]: v }, readOnly: false, protectedVmids: [103] });
      if (key === "vmid") continue; // the clone source is the path, not a vmid parameter
      expect([key, v, r]).not.toEqual([key, v, null]);
    }
  });
});

describe("volumeOwners", () => {
  it("finds it for a volume named without its storage too", () => {
    expect(volumeOwners(pathVolid(["nodes", "pve", "storage", "local", "content", "103", "custom.raw"]))).toEqual([103]);
    expect(pathVolid(["nodes", "pve", "storage", "local", "content", "local:103", "custom.raw"])).toBe("local:103/custom.raw");
    const input = { method: "DELETE", segments: ["nodes", "pve", "storage", "local", "content", "103", "custom.raw"], readOnly: false, protectedVmids: [103] };
    expect(guardDecision(input)).toMatch(/protected/);
  });
  it("finds the guest a volume belongs to", () => {
    expect(volumeOwners("local:backup/vzdump-qemu-103-2026_11_19-02_07_10.vma.zst")).toEqual([103]);
    expect(volumeOwners("nfs:103/vm-103-disk-0.qcow2").sort()).toEqual([103, 103]);
    expect(volumeOwners("local:iso/debian.iso")).toEqual([]);
  });
});

describe("guest editing requests", () => {
  const writes: [string, string, Record<string, unknown>][] = [
    ["PUT", "qemu/103/config", { net0: "virtio=BC:24:11:00:00:01,bridge=vmbr1", ipconfig0: "ip=dhcp", digest: "a" }],
    ["PUT", "lxc/103/config", { net1: "name=eth1,bridge=vmbr0,ip=dhcp", digest: "a" }],
    ["PUT", "lxc/103/config", { delete: "net1", digest: "a" }],
    ["PUT", "qemu/103/config", { delete: "net1,ipconfig1", digest: "a" }],
    ["PUT", "qemu/103/config", { startup: "order=2,up=30", digest: "a" }],
    ["PUT", "lxc/103/config", { delete: "startup", digest: "a" }],
    ["POST", "qemu/103/move_disk", { disk: "scsi0", storage: "tank", delete: 1, digest: "a" }],
    ["POST", "lxc/103/move_volume", { volume: "rootfs", storage: "tank", digest: "a" }],
    ["PUT", "qemu/103/config", { delete: "unused0", digest: "a" }],
    ["PUT", "lxc/103/config", { delete: "unused0", digest: "a" }],
    ["PUT", "qemu/103/unlink", { idlist: "unused0" }],
  ];
  const check = (method: string, path: string, body: unknown, opts: { readOnly?: boolean } = {}) =>
    guardDecision({ method, segments: ["nodes", "pve", ...path.split("/")], body, readOnly: opts.readOnly ?? false, protectedVmids: [103] });

  it.each(writes)("refuses %s %s %j on a protected guest and in read-only mode", (method, path, body) => {
    expect(check(method, path, body)).toMatch(/protected/);
    const other = path.replace("103", "104");
    expect(check(method, other, body)).toBeNull();
    expect(check(method, other, body, { readOnly: true })).toMatch(/read-only/);
  });
});

describe("backupJobRefusal", () => {
  const judge = async (job: unknown, changes: Record<string, string>, path = "cluster/backup/job1") => {
    const read: string[] = [];
    const pve = {
      request: async (_m: string, p: string) => {
        read.push(p);
        if (job instanceof Error) throw job;
        return { status: 200, data: job };
      },
    };
    return { refusal: await backupJobRefusal(pve, [103], "PUT", path.split("/"), changes), read };
  };

  it("refuses an edit that keeps a stored job stopping or pruning a protected guest", async () => {
    for (const job of [
      { vmid: "100,103", mode: "stop", remove: 0 },
      { vmid: "103", mode: "snapshot" },
      { all: 1, mode: "snapshot", remove: 1 },
      { pool: "prod", mode: "suspend", remove: 0 },
      {},
    ])
      expect((await judge(job, { enabled: "1" })).refusal, JSON.stringify(job)).toMatch(/PROTECTED_VMIDS/);
  });

  it("fails closed when the job cannot be read", async () => {
    expect((await judge(new Error("down"), { schedule: "daily" })).refusal).toMatch(/could not read/);
    expect((await judge(null, { schedule: "daily" })).refusal).toMatch(/could not read/);
  });

  it("keeps harmless edits working", async () => {
    for (const job of [
      { vmid: "100", mode: "stop" },
      { all: 1, exclude: "103", mode: "stop" },
      { vmid: "103", mode: "snapshot", remove: 0, "prune-backups": { "keep-last": "3" } },
    ])
      expect((await judge(job, { schedule: "daily" })).refusal, JSON.stringify(job)).toBeNull();
    // Turning a job off, or one that stays off, runs nothing.
    expect((await judge({ vmid: "103", mode: "stop" }, { enabled: "0" })).refusal).toBeNull();
    expect((await judge({ vmid: "103", mode: "stop", enabled: 0 }, { comment: "x" })).refusal).toBeNull();
  });

  it("does not read the job when the edit is judged by what it sends", async () => {
    expect((await judge({}, { vmid: "100" })).read).toEqual([]);
    expect((await judge({}, { mode: "snapshot", remove: "0" })).read).toEqual([]);
  });
});

describe("haRuleRefusal", () => {
  const judge = async (rule: unknown, method: string, path = "cluster/ha/rules/r1", protectedVmids = [103]) => {
    const read: string[] = [];
    const pve = {
      request: async (_m: string, p: string) => {
        read.push(p);
        if (rule instanceof Error) throw rule;
        return { status: 200, data: rule };
      },
    };
    return { refusal: await haRuleRefusal(pve, protectedVmids, method, path.split("/")), read };
  };

  it("refuses to change or delete a rule that holds a protected guest", async () => {
    for (const method of ["PUT", "DELETE"]) {
      const r = await judge({ resources: "vm:103,ct:104" }, method);
      expect(r.refusal).toMatch(/protected/);
      expect(r.read).toEqual(["cluster/ha/rules/r1"]);
      expect((await judge({ resources: "vm:104" }, method)).refusal).toBeNull();
    }
  });

  it("fails closed when the rule cannot be read", async () => {
    for (const rule of [new Error("down"), null, {}, "x"]) expect((await judge(rule, "PUT")).refusal).toMatch(/could not read/);
  });

  it("reads nothing for other requests, or with no protected guest", async () => {
    for (const r of [
      await judge({}, "POST", "cluster/ha/rules"),
      await judge({}, "GET"),
      await judge({}, "PUT", "cluster/ha/groups/g1"),
      await judge({}, "PUT", "cluster/ha/rules/r1", []),
    ])
      expect(r).toEqual({ refusal: null, read: [] });
  });
});
