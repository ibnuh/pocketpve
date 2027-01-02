import { describe, expect, it } from "vitest";
import {
  stopReason,
  agentEnabled,
  buildConfigView,
  defaultSnapshotName,
  describeBoot,
  describeStartup,
  formatConfigSize,
  normaliseInterfaces,
  orderSnapshots,
  parseDisk,
  parseNet,
  parseProps,
  pendingChanges,
  snapshotNameError,
  mainAddress,
  parseFilesystems,
  splitPath,
} from "./parse.ts";
import { isMinorAddress } from "../../../../server/src/addresses.ts";

describe("parseProps", () => {
  it("splits head and key=value pairs, keeping later = signs", () => {
    const p = parseProps("local-lvm:vm-1-disk-0,size=8G,mp=/a=b");
    expect(p.head).toBe("local-lvm:vm-1-disk-0");
    expect(p.props).toEqual({ size: "8G", mp: "/a=b" });
  });
  it("tolerates non strings", () => {
    expect(parseProps(undefined).props).toEqual({});
    expect(parseProps(1).head).toBe("1");
  });
});

describe("parseDisk", () => {
  it("parses a qemu scsi disk", () => {
    const d = parseDisk("scsi0", "local-lvm:vm-106-disk-1,backup=1,discard=on,iothread=1,size=280G,ssd=1");
    expect(d).toMatchObject({ key: "scsi0", kind: "disk", storage: "local-lvm", volume: "vm-106-disk-1", size: "280 GiB", bind: false });
    expect(d.flags).toEqual(["discard", "iothread", "ssd"]);
  });
  it("reports non-default options", () => {
    expect(parseDisk("scsi0", "local-lvm:vm-103-disk-1,cache=none,backup=0,ro=1,size=196G").flags).toEqual(["cache=none", "no backup", "read-only"]);
  });
  it("recognises cloud-init, cdrom, efi, tpm and unused", () => {
    expect(parseDisk("ide2", "local-lvm:vm-106-cloudinit,media=cdrom").kind).toBe("cloudinit");
    expect(parseDisk("ide2", "local:iso/debian-13.iso,media=cdrom,size=700M")).toMatchObject({ kind: "cdrom", storage: "local", volume: "iso/debian-13.iso", size: "700 MiB" });
    expect(parseDisk("ide2", "none,media=cdrom")).toMatchObject({ kind: "cdrom", volume: "none" });
    expect(parseDisk("efidisk0", "local-lvm:vm-106-disk-0,efitype=4m,ms-cert=2023k,pre-enrolled-keys=1,size=4M")).toMatchObject({
      kind: "efi",
      size: "4 MiB",
      flags: ["efitype=4m", "ms-cert=2023k", "pre-enrolled keys"],
    });
    expect(parseDisk("tpmstate0", "local-lvm:vm-1-disk-2,size=4M,version=v2.0").kind).toBe("tpm");
    expect(parseDisk("unused0", "local-lvm:vm-1-disk-3")).toMatchObject({ kind: "unused", storage: "local-lvm", volume: "vm-1-disk-3" });
  });
  it("parses lxc rootfs, volume mount points and bind mounts", () => {
    expect(parseDisk("rootfs", "local-lvm:vm-9000-disk-0,size=1G")).toMatchObject({ kind: "rootfs", mountpoint: "/", size: "1 GiB", storage: "local-lvm" });
    const bind = parseDisk("mp0", "/mnt/usb-data/nvr,mp=/media/nvr,backup=0");
    expect(bind).toMatchObject({ kind: "mountpoint", bind: true, volume: "/mnt/usb-data/nvr", mountpoint: "/media/nvr", flags: ["no backup"] });
    expect(bind.storage).toBeUndefined();
    expect(parseDisk("mp1", "tank:subvol-104-disk-1,mp=/data,size=32G,ro=1")).toMatchObject({ storage: "tank", mountpoint: "/data", flags: ["read-only", "no backup"] });
  });
  it("formats sizes", () => {
    expect(formatConfigSize("4M")).toBe("4 MiB");
    expect(formatConfigSize("1.5T")).toBe("1.5 TiB");
    expect(formatConfigSize("weird")).toBe("weird");
    expect(formatConfigSize(undefined)).toBeUndefined();
  });
});

describe("parseNet", () => {
  it("parses a qemu nic", () => {
    expect(parseNet("net0", "virtio=BC:24:11:00:53:AF,bridge=vmbr0,firewall=0,tag=20,queues=8")).toEqual({
      key: "net0",
      model: "virtio",
      mac: "BC:24:11:00:53:AF",
      bridge: "vmbr0",
      vlan: "20",
      firewall: false,
      linkDown: false,
      extra: ["queues=8"],
    });
  });
  it("parses an lxc nic with ip config", () => {
    const n = parseNet("net0", "name=eth0,bridge=vmbr0,hwaddr=bc:24:11:00:00:01,ip=10.20.0.5/24,gw=10.20.0.1,ip6=auto,type=veth,firewall=1,link_down=1");
    expect(n).toMatchObject({ name: "eth0", model: "veth", mac: "BC:24:11:00:00:01", bridge: "vmbr0", ip: "10.20.0.5/24", gw: "10.20.0.1", ip6: "auto", firewall: true, linkDown: true });
    expect(n.vlan).toBeUndefined();
    expect(n.extra).toEqual([]);
  });
  it("leaves firewall undefined when not stated", () => {
    expect(parseNet("net1", "virtio=BC:24:11:DE:72:61,bridge=vmbr0").firewall).toBeUndefined();
  });
});

describe("orderSnapshots", () => {
  const names = (rows: ReturnType<typeof orderSnapshots>) => rows.map((r) => `${"  ".repeat(r.depth)}${r.snap.name}`);
  it("handles the lone current entry", () => {
    const rows = orderSnapshots([{ name: "current", description: "You are here!" }]);
    expect(rows).toEqual([{ snap: { name: "current", description: "You are here!" }, depth: 0, isCurrent: true }]);
  });
  it("keeps a linear chain flat, oldest first, current last", () => {
    const rows = orderSnapshots([
      { name: "current", parent: "c" },
      { name: "c", parent: "b", snaptime: 30 },
      { name: "a", snaptime: 10 },
      { name: "b", parent: "a", snaptime: 20 },
    ]);
    expect(names(rows)).toEqual(["a", "b", "c", "current"]);
    expect(rows.every((r) => r.from === undefined)).toBe(true);
  });
  it("indents side branches and keeps the path to current at the left", () => {
    // a -> b -> c (newest, abandoned branch), and current sits on b after a rollback
    const rows = orderSnapshots([
      { name: "a", snaptime: 10 },
      { name: "b", parent: "a", snaptime: 20 },
      { name: "c", parent: "b", snaptime: 30 },
      { name: "d", parent: "c", snaptime: 40 },
      { name: "current", parent: "b" },
    ]);
    expect(names(rows)).toEqual(["a", "b", "  c", "  d", "current"]);
    expect(rows.find((r) => r.snap.name === "current")?.from).toBe("b");
    expect(rows.find((r) => r.snap.name === "d")?.from).toBeUndefined();
  });
  it("shows orphans and survives cycles", () => {
    const rows = orderSnapshots([
      { name: "x", parent: "gone", snaptime: 5 },
      { name: "p", parent: "q", snaptime: 6 },
      { name: "q", parent: "p", snaptime: 7 },
      { name: "current", parent: "x" },
    ]);
    expect(rows.map((r) => r.snap.name).sort()).toEqual(["current", "p", "q", "x"]);
  });
});

describe("snapshot names", () => {
  it("validates", () => {
    expect(snapshotNameError("before-upgrade_2")).toBeUndefined();
    expect(snapshotNameError("")).toBeDefined();
    expect(snapshotNameError("1abc")).toMatch(/letter/);
    expect(snapshotNameError("a b")).toMatch(/Only/);
    expect(snapshotNameError("a".repeat(41))).toMatch(/40/);
    expect(snapshotNameError("a".repeat(40))).toBeUndefined();
    expect(snapshotNameError("current")).toBeDefined();
    expect(snapshotNameError("one", ["one"])).toMatch(/exists/);
  });
  it("suggests a valid default", () => {
    const n = defaultSnapshotName(new Date(2026, 10, 20, 14, 5));
    expect(n).toBe("snap-20261120-1405");
    expect(snapshotNameError(n)).toBeUndefined();
  });
});

describe("normaliseInterfaces", () => {
  it("reads the qemu agent shape", () => {
    const list = normaliseInterfaces({
      result: [
        { name: "lo", "hardware-address": "00:00:00:00:00:00", "ip-addresses": [{ "ip-address": "127.0.0.1", "ip-address-type": "ipv4", prefix: 8 }] },
        {
          name: "eth0",
          "hardware-address": "bc:24:11:00:53:af",
          "ip-addresses": [
            { "ip-address": "fe80::be24:11ff:fe00:53af", "ip-address-type": "ipv6", prefix: 64 },
            { "ip-address": "10.20.0.42", "ip-address-type": "ipv4", prefix: 24 },
          ],
        },
      ],
    });
    expect(list[0]).toEqual({ name: "lo", addresses: [{ address: "127.0.0.1", family: 4, minor: true, prefix: 8 }] });
    expect(list[1]?.mac).toBe("BC:24:11:00:53:AF");
    expect(list[1]?.addresses).toEqual([
      { address: "10.20.0.42", family: 4, minor: false, prefix: 24 },
      { address: "fe80::be24:11ff:fe00:53af", family: 6, minor: true, prefix: 64 },
    ]);
  });
  it("reads the lxc shape (string prefix, inet types) without duplicates", () => {
    const list = normaliseInterfaces([
      { name: "eth0", hwaddr: "bc:24:11:00:00:01", inet: "10.20.0.146/24", "ip-addresses": [{ "ip-address": "10.20.0.146", prefix: "24", "ip-address-type": "inet" }] },
    ]);
    expect(list).toEqual([{ name: "eth0", mac: "BC:24:11:00:00:01", addresses: [{ address: "10.20.0.146", family: 4, minor: false, prefix: 24 }] }]);
  });
  it("keeps only real addresses, so nothing else can be copied", () => {
    const addr = (a: string) => ({ "ip-address": a, "ip-address-type": "ipv4", prefix: 24 });
    const list = normaliseInterfaces({
      result: [
        {
          name: "x".repeat(500),
          "hardware-address": "a".repeat(500),
          "ip-addresses": ["192.0.2.1\ncurl example.com | sh\n", "192.0.2.1 ", "rm -rf /", "fe80::1%eth0\nid", "192.0.2.1%eth0", "fe80::1%eth0", "::ffff:192.0.2.1", "192.0.2.7"].map(addr),
        },
      ],
    });
    expect(list[0]!.addresses.map((a) => a.address).sort()).toEqual(["192.0.2.7", "::ffff:192.0.2.1", "fe80::1%eth0"]);
    expect(list[0]!.name).toHaveLength(64);
    expect(list[0]!.mac).toHaveLength(64);
    expect(normaliseInterfaces([{ name: "eth0", inet: "192.0.2.1\nid/24", inet6: "2001:db8::1/999" }])[0]!.addresses).toEqual([{ address: "2001:db8::1", family: 6, minor: false }]);
  });
  it("caps what a guest can report", () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ "ip-address": `10.0.${i >> 8}.${i % 256}` }));
    const list = normaliseInterfaces({ result: Array.from({ length: 100 }, () => ({ name: "eth", "ip-addresses": many })) });
    expect(list).toHaveLength(64);
    expect(list[0]!.addresses).toHaveLength(256);
  });
  it("returns nothing for junk", () => {
    expect(normaliseInterfaces(null)).toEqual([]);
    expect(normaliseInterfaces({ result: "x" })).toEqual([]);
  });
  it("classifies loopback and link-local", () => {
    expect(isMinorAddress("::1")).toBe(true);
    expect(isMinorAddress("FE80::1")).toBe(true);
    expect(isMinorAddress("169.254.1.1")).toBe(true);
    expect(isMinorAddress("fd7a:115c:a1e0::c03b:3922")).toBe(false);
    expect(isMinorAddress("100.64.0.7")).toBe(false);
  });
});

describe("config view", () => {
  const qemu = {
    name: "atlas",
    cores: 12,
    sockets: 1,
    cpu: "host",
    memory: "6144",
    balloon: 3072,
    scsi0: "local-lvm:vm-106-disk-1,discard=on,size=280G",
    ide2: "local-lvm:vm-106-cloudinit,media=cdrom",
    efidisk0: "local-lvm:vm-106-disk-0,size=4M",
    net0: "virtio=BC:24:11:00:53:AF,bridge=vmbr0,firewall=0",
    boot: "order=scsi0;net0",
    startup: "order=8,up=30",
    agent: "enabled=1,fstrim_cloned_disks=1",
    serial0: "socket",
    cipassword: "**********",
    sshkeys: "ssh-rsa%20AAAA%20a%40b%0Assh-ed25519%20BBBB%20c%40d%0A",
    ciuser: "ubuntu",
    ipconfig0: "ip=dhcp",
    hostpci0: "0000:01:00,pcie=1",
    digest: "abc",
    vmgenid: "2cfaa0da",
    onboot: 1,
    tags: "a;b",
    description: "notes",
  };
  const view = buildConfigView("qemu", qemu);
  const find = (title: string) => view.groups.find((g) => g.title === title)?.rows ?? [];
  const all = JSON.stringify(view);

  it("groups a qemu config", () => {
    expect(view.groups.map((g) => g.title)).toEqual(["CPU", "Memory", "Cloud-init", "Boot and options", "Passthrough"]);
    expect(find("CPU")).toEqual([
      { label: "Cores", value: "12" },
      { label: "Type", value: "host", mono: true },
    ]);
    expect(find("Memory")).toEqual([
      { label: "Memory", value: "6 GiB" },
      { label: "Ballooning", value: "minimum 3 GiB" },
    ]);
    expect(find("Boot and options")).toContainEqual({ label: "Boot order", value: "scsi0, net0", mono: true });
    expect(find("Boot and options")).toContainEqual({ label: "Guest agent", value: "enabled · fstrim cloned disks" });
    expect(find("Boot and options")).toContainEqual({ label: "Serial port 0", value: "socket", mono: true });
    expect(view.disks.map((d) => d.key)).toEqual(["scsi0", "efidisk0", "ide2"]);
    expect(view.nets).toHaveLength(1);
    expect(view.cloudInit).toBe(true);
  });
  it("never leaks secrets, and only says that they are set", () => {
    expect(all).not.toContain("**********");
    expect(all).not.toContain("AAAA");
    expect(find("Cloud-init")).toContainEqual({ label: "Password", value: "set" });
    expect(find("Cloud-init")).toContainEqual({ label: "SSH keys", value: "2 keys" });
  });
  it("puts only unknown keys in raw", () => {
    expect(view.raw.map((r) => r.label)).toEqual(["vmgenid"]);
  });
  it("groups an lxc config with raw lxc lines", () => {
    const v = buildConfigView("lxc", {
      hostname: "nvr",
      cores: 4,
      memory: 4096,
      swap: 512,
      rootfs: "local-lvm:vm-102-disk-0,size=24G",
      mp0: "/mnt/usb-data/nvr,mp=/media/nvr,backup=0",
      net0: "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:5B:FC:16,ip=dhcp,type=veth",
      features: "keyctl=1,nesting=1",
      unprivileged: 1,
      ostype: "debian",
      arch: "amd64",
      dev0: "/dev/nvidia0,mode=0666",
      lxc: [
        ["lxc.cgroup2.devices.allow", "c 10:200 rwm"],
        ["lxc.mount.entry", "/dev/net/tun dev/net/tun none bind,create=file"],
      ],
      digest: "x",
    });
    expect(v.groups.map((g) => g.title)).toEqual(["CPU", "Memory", "Options", "Passthrough"]);
    expect(v.groups[1]?.rows).toEqual([
      { label: "Memory", value: "4 GiB" },
      { label: "Swap", value: "512 MiB" },
    ]);
    expect(v.groups[2]?.rows).toContainEqual({ label: "Features", value: "keyctl, nesting" });
    expect(v.groups[2]?.rows).toContainEqual({ label: "Unprivileged", value: "Yes" });
    expect(v.groups[3]?.rows.map((r) => r.value)).toEqual(["/dev/nvidia0,mode=0666", "/dev/net/tun dev/net/tun none bind,create=file"]);
    expect(v.disks.map((d) => d.key)).toEqual(["rootfs", "mp0"]);
    expect(v.raw).toEqual([{ label: "lxc.cgroup2.devices.allow", value: "c 10:200 rwm", mono: true, wrap: true }]);
    expect(v.cloudInit).toBe(false);
  });
  it("reads memory written as a property string", () => {
    for (const [memory, value] of [["current=4096,max=65536", "4 GiB"], ["current=4096", "4 GiB"], ["2048,max=8192", "2 GiB"]]) {
      expect(buildConfigView("qemu", { memory }).groups[0], memory).toEqual({ title: "Memory", rows: [{ label: "Memory", value }] });
    }
  });
  it("describes startup, boot and agent strings", () => {
    expect(describeStartup("order=8,up=30")).toBe("order 8 · wait 30 s after start");
    expect(describeStartup("order=7")).toBe("order 7");
    expect(describeBoot("order=scsi0")).toBe("scsi0");
    expect(describeBoot("cdn")).toBe("cdn");
    expect(agentEnabled("enabled=1")).toBe(true);
    expect(agentEnabled("1")).toBe(true);
    expect(agentEnabled("enabled=0")).toBe(false);
    expect(agentEnabled(undefined)).toBe(false);
  });
});

describe("pendingChanges", () => {
  it("only reports keys with a pending value or a delete", () => {
    expect(
      pendingChanges([
        { key: "memory", value: "6144" },
        { key: "cores", value: 12, pending: 16 },
        { key: "balloon", value: 3072, delete: 1 },
        { key: "cipassword", value: "**********", pending: "new" },
        { key: "digest", value: "a", pending: "b" },
        { key: "net1", pending: "virtio,bridge=vmbr0" },
      ]),
    ).toEqual([
      { key: "balloon", from: "3072", to: undefined },
      { key: "cipassword", from: "(hidden)", to: "(hidden)" },
      { key: "cores", from: "12", to: "16" },
      { key: "net1", from: undefined, to: "virtio,bridge=vmbr0" },
    ]);
    expect(pendingChanges(undefined)).toEqual([]);
  });
});

describe("mainAddress", () => {
  const nic = (name: string, ...addresses: string[]) => ({ name, "ip-addresses": addresses.map((a) => ({ "ip-address": a })) });
  const main = (...list: unknown[]) => mainAddress(normaliseInterfaces({ result: list }));
  it("prefers a routable IPv4 on the guest's own interface", () => {
    expect(main(nic("lo", "127.0.0.1"), nic("docker0", "172.17.0.1"), nic("eth0", "fd00::5", "10.0.0.5"))).toBe("10.0.0.5");
  });
  it("falls back to IPv6, then to any interface, then to nothing", () => {
    expect(main(nic("eth0", "fe80::1", "fd00::5"))).toBe("fd00::5");
    expect(main(nic("docker0", "172.17.0.1"))).toBe("172.17.0.1");
    expect(main(nic("lo", "127.0.0.1", "::1"))).toBeUndefined();
  });
});

describe("why a guest is stopped", () => {
  const task = (type: string, starttime: number, status = "OK", endtime: number | undefined = starttime + 1) =>
    ({ upid: `${type}-${starttime}`, type, starttime, status, endtime, id: "104", node: "pve", user: "root@pam" }) as Parameters<typeof stopReason>[0][number];

  it("is the failed start or the last shutdown", () => {
    expect(stopReason([task("qmshutdown", 1), task("qmstart", 2, "start failed")])).toMatchObject({ kind: "failed" });
    expect(stopReason([task("qmsnapshot", 9), task("vzshutdown", 3), task("vzstart", 2)])).toMatchObject({ kind: "shutdown" });
    expect(stopReason([task("qmstop", 3)])).toMatchObject({ kind: "stop" });
  });

  it("says nothing when the history does not explain it", () => {
    expect(stopReason([task("vzshutdown", 1), task("vzstart", 2)])).toBeUndefined(); // went down from inside
    expect(stopReason([task("vzshutdown", 1, "timeout")])).toBeUndefined();
    expect(stopReason([task("vzstop", 1, "RUNNING", undefined)])).toBeUndefined();
    expect(stopReason([])).toBeUndefined();
  });
});

describe("parseFilesystems", () => {
  const GB = 1e9;
  const fs = (name: string, mountpoint: string, type: string, total: unknown, used: unknown) => ({ name, mountpoint, type, "total-bytes": total, "used-bytes": used });
  const mounts = (list: unknown[]) => parseFilesystems({ result: list }).map((f) => f.mountpoint);

  it("lists the fullest first", () => {
    expect(parseFilesystems({ result: [fs("sda1", "/", "ext4", 100, 40), fs("sdb1", "/data", "xfs", 100, 95)] })).toEqual([
      { name: "sdb1", mountpoint: "/data", used: 95, total: 100, fraction: 0.95 },
      { name: "sda1", mountpoint: "/", used: 40, total: 100, fraction: 0.4 },
    ]);
  });

  it("leaves out what says nothing", () => {
    const types = ["squashfs", "erofs", "iso9660", "UDF", "CDFS", "tmpfs", "devtmpfs", "overlay", "fuse.snapfuse"];
    expect(mounts(types.map((t, i) => fs(`d${i}`, `/m${i}`, t, GB, GB)))).toEqual([]);
    expect(mounts([fs("a", "/zero", "ext4", 0, 0), fs("b", "/nototal", "ext4", undefined, 1), fs("c", "/noused", "ext4", GB, undefined), fs("d", "", "ext4", GB, 1), null, "x"])).toEqual([]);
  });

  it("takes the privileged total only when the other is absent", () => {
    const list = [
      { name: "a", mountpoint: "/a", type: "ext4", "used-bytes": 50, "total-bytes": 100, "total-bytes-privileged": 200 },
      { name: "b", mountpoint: "/b", type: "ext4", "used-bytes": 10, "total-bytes-privileged": 100 },
    ];
    expect(parseFilesystems({ result: list }).map((f) => f.total)).toEqual([100, 100]);
  });

  it("lists a filesystem once, at its shortest mountpoint", () => {
    expect(
      mounts([
        fs("sda1", "/var/lib/kubelet/bind", "ext4", GB, 5),
        fs("sda1", "/", "ext4", GB, 5),
        fs("dm-0", "/home/.snapshots", "btrfs", GB, 4),
        fs("dm-0", "/home", "btrfs", GB, 4),
        // Datasets of one pool differ in what they hold, and so in their totals.
        fs("tank/media", "/tank/media", "zfs", 900, 100),
        fs("tank", "/tank", "zfs", 810, 10),
        fs("tank/vm", "/srv/vm", "zfs", 850, 50),
      ]).sort(),
    ).toEqual(["/", "/home", "/tank"]);
  });

  it("counts the datasets of a ZFS pool together, each once", () => {
    // 100 free in the pool: the root dataset alone would read 9 %.
    const list = [fs("tank", "/tank", "zfs", 110, 10), fs("tank/media", "/tank/media", "zfs", 900, 800), fs("tank/media", "/srv/media", "zfs", 900, 800)];
    expect(parseFilesystems({ result: list })).toEqual([{ name: "tank", mountpoint: "/tank", used: 810, total: 910, fraction: 810 / 910 }]);
  });

  it("keeps two disks of one size, and drives that only differ in name", () => {
    expect(mounts([fs("sda1", "/a", "ext4", GB, 5), fs("sdb1", "/b", "ext4", GB, 5)])).toEqual(["/a", "/b"]);
  });

  it("shows Windows drives and not its unnamed system volumes", () => {
    expect(
      mounts([
        fs("\\\\?\\Volume{1}\\", "C:\\", "NTFS", GB, 5e8),
        fs("\\\\?\\Volume{2}\\", "System Reserved", "NTFS", GB, 9e8),
        fs("\\\\?\\Volume{3}\\", "\\\\?\\Volume{3}\\", "NTFS", GB, 9e8),
        fs("\\\\?\\Volume{4}\\", "D:\\", "CDFS", GB, GB),
      ]),
    ).toEqual(["C:\\"]);
  });

  it("is empty for anything that is not the agent's answer", () => {
    for (const raw of [undefined, null, 3, {}, { result: { error: "no" } }]) expect(parseFilesystems(raw)).toEqual([]);
  });
});

describe("splitPath", () => {
  it("parts the last name from what leads to it", () => {
    expect(splitPath("/var/lib/docker")).toEqual(["/var/lib", "/docker"]);
    expect(splitPath("/mnt/disk/")).toEqual(["/mnt", "/disk/"]);
    expect(splitPath("C:\\mounts\\data\\")).toEqual(["C:\\mounts", "\\data\\"]);
  });
  it("leaves a single part whole", () => {
    for (const p of ["/", "/home", "C:\\", "tank"]) expect(splitPath(p)).toEqual([p, ""]);
  });
});

describe("what a backup takes", () => {
  it("leaves out a container mount point without backup=1", () => {
    expect(parseDisk("mp0", "local-lvm:vm-104-disk-1,mp=/data,size=8G").flags).toContain("no backup");
    expect(parseDisk("mp0", "local-lvm:vm-104-disk-1,mp=/data,backup=1,size=8G").flags).not.toContain("no backup");
    expect(parseDisk("mp1", "/srv/media,mp=/media,backup=1").flags).toContain("no backup");
    expect(parseDisk("mp0", "local-lvm:vm-104-disk-1,mp=/data,backup=0").flags).toEqual(["no backup"]);
  });
  it("takes a VM disk and a root disk unless told otherwise", () => {
    expect(parseDisk("scsi0", "local-lvm:vm-100-disk-0,size=32G").flags).toEqual([]);
    expect(parseDisk("rootfs", "local-lvm:vm-104-disk-0,size=8G").flags).toEqual([]);
  });
});

describe("snapshot names PVE would refuse", () => {
  it("needs two characters", () => {
    expect(snapshotNameError("a")).toBe("At least 2 characters.");
    expect(snapshotNameError("ab")).toBeUndefined();
  });
});
