/** The demo's first-visit world: three invented hosts.
 *
 *  - "home": one node with the guests of web/scripts/fixtures.mjs;
 *  - "lab": a 3-node cluster with HA and Ceph (web/scripts/fixtures-cluster.mjs);
 *  - "offsite": a small node that is asleep until woken (Wake-on-LAN).
 *
 *  Addresses are private or documentation ranges; nothing here names a real machine. */
import type { Alert, AlertSettings } from "../lib/alerts.ts";
import type { ActivityEvent } from "../lib/activity.ts";
import type { GuestType } from "../lib/pve-types.ts";
import { seedExtras } from "./extras-model.ts";
import type { DemoGuest, DemoHost, DemoNode, DemoState, DemoStorage, DemoTask, DemoVolume } from "./model.ts";
import { SCHEMA } from "./model.ts";
import { seedAgents } from "./routes-agents.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const DAY = 86_400_000;

const hex2 = (n: number) => (n & 0xff).toString(16).toUpperCase().padStart(2, "0");
export const macFor = (vmid: number, i = 0) => `BC:24:11:${hex2(vmid >> 8)}:${hex2(vmid)}:${hex2(0x10 + i)}`;

interface GuestSpec {
  type: GuestType;
  vmid: number;
  name: string;
  running: boolean;
  node: string;
  cores?: number;
  memGiB?: number;
  diskGiB?: number;
  cpu?: number;
  mem?: number;
  ip?: string;
  tags?: string;
  description?: string;
  ostype?: string;
  onboot?: boolean;
  lock?: string;
  hastate?: string;
  template?: boolean;
  storage?: string;
  uptimeS?: number;
}

function guestConfig(s: GuestSpec): Record<string, string | number> {
  const cores = s.cores ?? 2;
  const memory = Math.round((s.memGiB ?? 2) * 1024);
  const disk = s.diskGiB ?? (s.type === "qemu" ? 32 : 8);
  const storage = s.storage ?? "local-lvm";
  const c: Record<string, string | number> = {};
  if (s.type === "qemu") {
    Object.assign(c, {
      name: s.name,
      cores,
      sockets: 1,
      cpu: "x86-64-v2-AES",
      memory,
      ostype: s.ostype ?? "l26",
      scsihw: "virtio-scsi-single",
      scsi0: `${storage}:vm-${s.vmid}-disk-0,iothread=1,size=${disk}G`,
      ide2: "none,media=cdrom",
      net0: `virtio=${macFor(s.vmid)},bridge=vmbr0,firewall=1`,
      boot: "order=scsi0;ide2;net0",
      agent: "1",
      numa: 0,
      smbios1: `uuid=6f1c${String(s.vmid).padStart(4, "0")}-3c2b-4d1e-9a7f-0c5e2b1d${String(s.vmid).padStart(4, "0")}`,
      vmgenid: `a1b2c3d4-${String(s.vmid).padStart(4, "0")}-4e5f-8a9b-0c1d2e3f4a5b`,
      meta: "creation-qemu=10.0.2,ctime=1758000000",
    });
    if (s.ostype === "win11") Object.assign(c, { bios: "ovmf", machine: "pc-q35-10.0", efidisk0: `${storage}:vm-${s.vmid}-disk-1,efitype=4m,pre-enrolled-keys=1,size=4M`, tpmstate0: `${storage}:vm-${s.vmid}-disk-2,size=4M,version=v2.0` });
  } else {
    Object.assign(c, {
      hostname: s.name,
      arch: "amd64",
      cores,
      memory,
      swap: 512,
      ostype: s.ostype ?? "debian",
      rootfs: `${storage}:subvol-${s.vmid}-disk-0,size=${disk}G`,
      net0: `name=eth0,bridge=vmbr0,firewall=1,hwaddr=${macFor(s.vmid)},ip=${s.ip ? `${s.ip}/24` : "dhcp"}${s.ip ? `,gw=${s.ip.replace(/\.\d+$/, ".1")}` : ""},type=veth`,
      unprivileged: 1,
      features: "nesting=1",
    });
  }
  if (s.onboot ?? s.running) c.onboot = 1;
  if (s.tags) c.tags = s.tags;
  if (s.description) c.description = s.description;
  if (s.template) c.template = 1;
  return c;
}

function guest(s: GuestSpec, now: number): DemoGuest {
  return {
    type: s.type,
    vmid: s.vmid,
    node: s.node,
    status: s.running ? "running" : "stopped",
    since: s.running ? now - (s.uptimeS ?? 1_054_321) * 1000 : now - 3 * DAY,
    config: guestConfig(s),
    pending: {},
    snapshots: [],
    load: { cpu: s.cpu ?? 0.02, mem: s.mem ?? 0.4, disk: 0.35, net: 0.5 + (s.vmid % 7) / 7 },
    ...(s.lock ? { lock: s.lock } : {}),
    ...(s.hastate ? { hastate: s.hastate } : {}),
  };
}

const snap = (name: string, ageDays: number, description: string, now: number, parent?: string, vmstate: 0 | 1 = 0) => ({
  name,
  description,
  snaptime: Math.floor((now - ageDays * DAY) / 1000),
  vmstate,
  ...(parent ? { parent } : {}),
});

function node(name: string, ip: string, o: Partial<DemoNode> = {}, now: number): DemoNode {
  return {
    node: name,
    ip,
    cpuModel: "AMD Ryzen 7 5700G with Radeon Graphics",
    cpus: 16,
    memTotal: 62.7 * GiB,
    rootTotal: 93.9 * GiB,
    bootedAt: now - 3_912_345_000,
    online: true,
    ...o,
  };
}

const stamp = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}_${p(d.getMonth() + 1)}_${p(d.getDate())}-${p(d.getHours())}_${p(d.getMinutes())}_${p(d.getSeconds())}`;
};

export function backupVolume(storage: string, type: GuestType, vmid: number, ctimeMs: number, size: number, notes?: string, prot = false): DemoVolume {
  const ext = type === "qemu" ? "vma.zst" : "tar.zst";
  return {
    volid: `${storage}:backup/vzdump-${type}-${vmid}-${stamp(ctimeMs)}.${ext}`,
    content: "backup",
    size,
    ctime: Math.floor(ctimeMs / 1000),
    format: ext,
    vmid,
    subtype: type,
    ...(notes ? { notes } : {}),
    ...(prot ? { protected: 1 as const } : {}),
  };
}

const iso = (storage: string, name: string, size: number, ctimeMs: number): DemoVolume => ({
  volid: `${storage}:iso/${name}`,
  content: "iso",
  size,
  ctime: Math.floor(ctimeMs / 1000),
  format: "iso",
});
const tmpl = (storage: string, name: string, size: number, ctimeMs: number): DemoVolume => ({
  volid: `${storage}:vztmpl/${name}`,
  content: "vztmpl",
  size,
  ctime: Math.floor(ctimeMs / 1000),
  format: name.endsWith(".tar") ? "tar" : name.replace(/^.*\.tar\./, "t"),
});

/** A finished task in the history. */
function pastTask(host: string, nodeName: string, agoMs: number, durMs: number, type: string, id: string, status: string, now: number, user = "root@pam!pocketpve", log: string[] = []): DemoTask {
  const start = now - agoMs;
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
  const pid = (agoMs / 1000 + host.length * 7919) % 0xfffff;
  return {
    upid: `UPID:${nodeName}:${hex(Math.floor(pid))}:${hex(Math.floor(start / 10) % 0xffffffff)}:${hex(Math.floor(start / 1000))}:${type}:${id}:${user}:`,
    node: nodeName,
    type,
    id,
    user,
    start,
    duration: durMs,
    status,
    end: start + durMs,
    log: log.length ? [...log, status === "OK" ? "TASK OK" : `TASK ERROR: ${status}`] : [status === "OK" ? "TASK OK" : `TASK ERROR: ${status}`],
  };
}

function history(host: string, nodeName: string, vmids: number[], types: Record<number, GuestType>, now: number): DemoTask[] {
  const out: DemoTask[] = [];
  // A nightly backup job for each of the last 14 nights, plus a sprinkle of power actions.
  for (let d = 1; d <= 14; d++) {
    const at = now - d * DAY + 2 * 3600_000 - (now % DAY);
    const log = vmids.flatMap((vmid, i) =>
      d === 9 && i === 0
        ? [`INFO: Starting Backup of VM ${vmid} (${types[vmid] ?? "lxc"})`, `ERROR: Backup of VM ${vmid} failed - unable to create temporary directory '/mnt/pve/backup/dump/vzdump-${types[vmid] ?? "lxc"}-${vmid}.tmp': No space left on device`]
        : [`INFO: Starting Backup of VM ${vmid} (${types[vmid] ?? "lxc"})`, `INFO: Finished Backup of VM ${vmid} (00:0${1 + (vmid % 8)}:1${vmid % 10})`],
    );
    out.push(pastTask(host, nodeName, now - at, 1_200_000 + (d % 3) * 300_000, "vzdump", "", d === 9 ? "job errors" : "OK", now, "root@pam", log));
  }
  const kinds = ["start", "shutdown", "reboot", "snapshot"];
  vmids.forEach((vmid, i) => {
    const type = types[vmid] ?? "lxc";
    const p = type === "qemu" ? "qm" : "vz";
    const kind = kinds[i % kinds.length]!;
    out.push(pastTask(host, nodeName, (i + 1) * 5 * 3600_000 + 600_000, 3000 + i * 400, `${p}${kind}`, String(vmid), "OK", now));
  });
  out.push(pastTask(host, nodeName, 30_000_000, 12_000, "aptupdate", "", "OK", now, "root@pam"));
  return out;
}

function homeHost(now: number): DemoHost {
  const N = "proxmox";
  const g = (type: GuestType, vmid: number, name: string, running: boolean, o: Partial<GuestSpec> = {}) => guest({ type, vmid, name, running, node: N, ...o }, now);
  const guests: DemoGuest[] = [
    g("qemu", 100, "opnsense", true, { cpu: 0.034, mem: 0.52, memGiB: 4, ip: "10.20.0.1", tags: "network", uptimeS: 3_912_000, ostype: "other", description: "Edge firewall and router.\n\n- WAN on `vmbr1`\n- LAN on `vmbr0`" }),
    g("qemu", 101, "homeassistant", true, { cpu: 0.071, mem: 0.78, memGiB: 4, tags: "home", description: "Home Assistant OS. Zigbee stick passed through on USB." }),
    g("qemu", 103, "devbox", true, { cpu: 0.412, mem: 0.88, memGiB: 16, cores: 8, tags: "dev", uptimeS: 86_400 * 3 + 4000, diskGiB: 128, description: "Build machine. **Protected**: PocketPVE refuses power and config changes here." }),
    g("qemu", 104, "windows-11-ltsc", false, { memGiB: 16, cores: 8, tags: "gpu", ostype: "win11", diskGiB: 256, onboot: false }),
    g("qemu", 105, "truenas", true, { cpu: 0.122, mem: 0.96, memGiB: 8, cores: 4, tags: "storage", diskGiB: 32 }),
    g("lxc", 110, "pihole", true, { cpu: 0.004, mem: 0.21, memGiB: 0.5, ip: "10.20.0.53", tags: "dns;network", diskGiB: 4 }),
    g("lxc", 111, "nginx-proxy-manager", true, { cpu: 0.012, mem: 0.33, memGiB: 1, ip: "10.20.0.80", tags: "network" }),
    g("lxc", 112, "jellyfin", true, { cpu: 0.273, mem: 0.64, memGiB: 4, cores: 4, ip: "10.20.0.96", tags: "media", diskGiB: 16 }),
    g("lxc", 113, "paperless-ngx", true, { cpu: 0.021, mem: 0.71, memGiB: 2, ip: "10.20.0.113", tags: "docs" }),
    g("lxc", 114, "vaultwarden", true, { cpu: 0.002, mem: 0.18, memGiB: 0.5, ip: "10.20.0.114" }),
    g("lxc", 115, "gitea", true, { cpu: 0.008, mem: 0.41, memGiB: 1, ip: "10.20.0.115", tags: "dev" }),
    g("lxc", 116, "postgres", true, { cpu: 0.055, mem: 0.57, memGiB: 4, ip: "10.20.0.116", tags: "db", diskGiB: 32 }),
    g("lxc", 117, "grafana", true, { cpu: 0.015, mem: 0.38, memGiB: 1, ip: "10.20.0.117", tags: "monitoring" }),
    g("lxc", 118, "prometheus", true, { cpu: 0.043, mem: 0.62, memGiB: 2, ip: "10.20.0.118", tags: "monitoring", diskGiB: 24 }),
    g("lxc", 119, "uptime-kuma", true, { cpu: 0.006, mem: 0.29, memGiB: 0.5, ip: "10.20.0.119", tags: "monitoring" }),
    g("lxc", 120, "immich", false, { memGiB: 6, tags: "media", diskGiB: 64, onboot: true }),
    g("lxc", 121, "minecraft", false, { memGiB: 8, cores: 4, onboot: false }),
    g("qemu", 9000, "debian-13-cloud", false, { template: true, memGiB: 2, tags: "template", description: "Cloud-init template. Clone it to make a new VM.", onboot: false, diskGiB: 8 }),
  ];
  const byId = (id: number) => guests.find((x) => x.vmid === id)!;
  // An old disk left over from a move.
  byId(105).config.unused0 = "local-lvm:vm-105-disk-1";
  byId(100).config.net1 = `virtio=${macFor(100, 1)},bridge=vmbr1`;
  // Serial consoles: the terminal works for these VMs too.
  byId(100).config.serial0 = "socket";
  byId(103).config.serial0 = "socket";
  byId(101).snapshots = [snap("before-2026-10", 34, "Before the October update", now), snap("before-2026-11", 6, "Before the November update", now, "before-2026-10")];
  byId(112).snapshots = [snap("pre-upgrade", 12, "Jellyfin 10.10 before the upgrade", now)];
  byId(116).snapshots = [snap("schema-v41", 3, "Before migrating to schema v41", now)];
  for (const id of [101, 112, 116]) byId(id).config.parent = byId(id).snapshots.at(-1)!.name;

  const storages: DemoStorage[] = [
    {
      storage: "local",
      nodes: [N],
      plugintype: "dir",
      content: "iso,vztmpl,backup,import",
      shared: 0,
      total: 93.9 * GiB,
      base: 26 * GiB,
      growth: 0,
      growthT0: now,
      volumes: [
        iso("local", "debian-13.1.0-amd64-netinst.iso", 754 * MiB, now - 40 * DAY),
        iso("local", "ubuntu-24.04.3-live-server-amd64.iso", 3.1 * GiB, now - 70 * DAY),
        iso("local", "virtio-win-0.1.271.iso", 709 * MiB, now - 90 * DAY),
        iso("local", "TrueNAS-SCALE-25.04.2.iso", 1.9 * GiB, now - 120 * DAY),
        tmpl("local", "debian-13-standard_13.1-2_amd64.tar.zst", 128 * MiB, now - 40 * DAY),
        tmpl("local", "ubuntu-24.04-standard_24.04-2_amd64.tar.zst", 141 * MiB, now - 80 * DAY),
        tmpl("local", "alpine-3.22-default_20250617_amd64.tar.xz", 3 * MiB, now - 60 * DAY),
      ],
    },
    { storage: "local-lvm", nodes: [N], plugintype: "lvmthin", content: "images,rootdir", shared: 0, total: 794 * GiB, base: 660 * GiB, growth: 2.4 * GiB, growthT0: now, volumes: [] },
    { storage: "backup-nas", nodes: [N], plugintype: "nfs", content: "backup", shared: 1, total: 3.58 * 1024 * GiB, base: 1.1 * 1024 * GiB, growth: 6 * GiB, growthT0: now, volumes: [] },
    { storage: "sata-data", nodes: [N], plugintype: "lvmthin", content: "images,rootdir", shared: 0, total: 931 * GiB, base: 214 * GiB, growth: 0, growthT0: now, volumes: [] },
  ];
  const nas = storages[2]!;
  const sizes: Record<number, number> = { 100: 1.2 * GiB, 101: 6.4 * GiB, 110: 410 * MiB, 112: 2.1 * GiB, 113: 1.4 * GiB, 114: 220 * MiB, 115: 690 * MiB, 116: 4.8 * GiB, 117: 380 * MiB, 118: 3.3 * GiB };
  for (const [id, size] of Object.entries(sizes)) {
    const vmid = Number(id);
    const type = byId(vmid).type;
    for (const d of [1, 2, 3, 8]) nas.volumes.push(backupVolume("backup-nas", type, vmid, now - d * DAY - (now % DAY) + 2 * 3600_000 + vmid * 9000, Math.round(size * (1 - d * 0.01)), d === 8 ? "weekly" : `{{guestname}} nightly`.replace("{{guestname}}", byId(vmid).config.name as string ?? (byId(vmid).config.hostname as string)), d === 8 && vmid === 116));
  }
  storages[0]!.volumes.push(backupVolume("local", "lxc", 112, now - 12 * DAY, 2.0 * GiB, "Before upgrading to 10.10", true));

  const types: Record<number, GuestType> = Object.fromEntries(guests.map((x) => [x.vmid, x.type]));
  const tasks = history("home", N, [113, 101, 120, 115, 112, 110, 117, 104], types, now);
  tasks.push(pastTask("home", N, 3600_000, 2000, "qmstart", "104", "start failed: QEMU exited with code 1", now, "root@pam!pocketpve", [
    "kvm: -device vfio-pci,host=0000:01:00.0,id=hostpci0,bus=ich9-pcie-port-1,addr=0x0: vfio 0000:01:00.0: failed to open /dev/vfio/1: Device or resource busy",
  ]));
  tasks.sort((a, b) => b.start - a.start);

  const base: Omit<DemoHost, "x"> = {
    id: "home",
    name: "home",
    url: "https://10.20.0.2:8006",
    nodes: [node(N, "10.20.0.2", {}, now)],
    guests,
    storages,
    tasks,
    protectedVmids: [103],
    online: true,
    wol: false,
    rebootRequired: false,
    pid: 0x1a2b3,
  };
  return { ...base, x: seedExtras(base, now) };
}

function labHost(now: number): DemoHost {
  const g = (type: GuestType, vmid: number, nodeName: string, name: string, running: boolean, o: Partial<GuestSpec> = {}) =>
    guest({ type, vmid, name, running, node: nodeName, storage: "ceph-vm", ...o }, now);
  const guests: DemoGuest[] = [
    g("qemu", 200, "pve1", "web", true, { hastate: "started", tags: "prod", cpu: 0.06, memGiB: 4 }),
    g("qemu", 201, "pve1", "gpu-desktop", true, { memGiB: 16, cpu: 0.3, cores: 8, storage: "local-lvm" }),
    g("qemu", 202, "pve2", "db", true, { hastate: "started", memGiB: 8, cpu: 0.21, cores: 4, tags: "prod" }),
    g("qemu", 203, "pve3", "backup-test", false, { onboot: false }),
    g("lxc", 210, "pve1", "pihole-2", true, { hastate: "started", memGiB: 0.5, ip: "10.30.0.53", tags: "dns" }),
    g("lxc", 211, "pve2", "grafana", true, { memGiB: 1, ip: "10.30.0.61" }),
    g("lxc", 212, "pve3", "jellyfin-lab", true, { memGiB: 4, cpu: 0.18, ip: "10.30.0.96" }),
    g("lxc", 213, "pve3", "old-wiki", false, { hastate: "stopped", onboot: false }),
    g("lxc", 214, "pve2", "k3s-agent", true, { memGiB: 4, cores: 4, cpu: 0.12, ip: "10.30.0.71", tags: "k8s" }),
  ];
  // A VM set up with cloud-init, so its addresses can be edited.
  const db = guests.find((x) => x.vmid === 202)!;
  Object.assign(db.config, { ide2: "ceph-vm:vm-202-cloudinit,media=cdrom", ipconfig0: "ip=10.30.0.40/24,gw=10.30.0.1" });
  const nodes = [
    node("pve1", "10.30.0.11", { cpuModel: "AMD EPYC 4344P 8-Core Processor", memTotal: 64 * GiB, bootedAt: now - 1_900_000_000 }, now),
    node("pve2", "10.30.0.12", { cpuModel: "AMD EPYC 4344P 8-Core Processor", memTotal: 64 * GiB, bootedAt: now - 1_900_000_000 }, now),
    node("pve3", "10.30.0.13", { cpuModel: "Intel Core i5-12500T", cpus: 12, memTotal: 32 * GiB, bootedAt: now - 820_000_000 }, now),
  ];
  const all = nodes.map((n) => n.node);
  const storages: DemoStorage[] = [
    ...all.map((n): DemoStorage => ({ storage: "local", nodes: [n], plugintype: "dir", content: "iso,vztmpl,backup", shared: 0, total: 94 * GiB, base: 20 * GiB, growth: 0, growthT0: now, volumes: [] })),
    ...all.map((n): DemoStorage => ({ storage: "local-lvm", nodes: [n], plugintype: "lvmthin", content: "images,rootdir", shared: 0, total: 400 * GiB, base: (n === "pve2" ? 340 : 120) * GiB, growth: n === "pve2" ? 4.5 * GiB : 0, growthT0: now, volumes: [] })),
    { storage: "ceph-vm", nodes: all, plugintype: "rbd", content: "images,rootdir", shared: 1, total: 5.2 * 1024 * GiB, base: 1.4 * 1024 * GiB, growth: 9 * GiB, growthT0: now, volumes: [] },
    {
      storage: "cephfs",
      nodes: all,
      plugintype: "cephfs",
      content: "iso,vztmpl,backup",
      shared: 1,
      total: 5.2 * 1024 * GiB,
      base: 210 * GiB,
      growth: 0,
      growthT0: now,
      volumes: [
        iso("cephfs", "debian-13.1.0-amd64-netinst.iso", 754 * MiB, now - 30 * DAY),
        tmpl("cephfs", "debian-13-standard_13.1-2_amd64.tar.zst", 128 * MiB, now - 30 * DAY),
        backupVolume("cephfs", "qemu", 202, now - DAY, 7.4 * GiB, "db nightly"),
        backupVolume("cephfs", "qemu", 200, now - DAY, 3.1 * GiB, "web nightly"),
        backupVolume("cephfs", "lxc", 210, now - DAY, 300 * MiB, "pihole-2 nightly"),
      ],
    },
  ];
  const types: Record<number, GuestType> = Object.fromEntries(guests.map((x) => [x.vmid, x.type]));
  const tasks = [...history("lab", "pve1", [200, 210, 201], types, now), ...history("lab", "pve2", [202, 211, 214], types, now).slice(14), ...history("lab", "pve3", [212, 213], types, now).slice(14)];
  tasks.push(pastTask("lab", "pve2", 9 * 3600_000, 41_000, "qmigrate", "202", "OK", now));
  tasks.sort((a, b) => b.start - a.start);
  const base: Omit<DemoHost, "x"> = {
    id: "lab",
    name: "lab",
    url: "https://10.30.0.11:8006",
    cluster: "lab",
    nodes,
    guests,
    storages,
    tasks,
    protectedVmids: [],
    online: true,
    wol: false,
    rebootRequired: true,
    pid: 0x2b3c4,
  };
  return { ...base, x: seedExtras(base, now) };
}

function offsiteHost(now: number): DemoHost {
  const N = "pve-offsite";
  const guests = [
    guest({ type: "qemu", vmid: 300, name: "pbs", running: true, node: N, memGiB: 8, cores: 4, cpu: 0.05, tags: "backup", description: "Proxmox Backup Server for off-site copies." }, now),
    guest({ type: "lxc", vmid: 310, name: "syncthing", running: true, node: N, memGiB: 1, ip: "192.168.50.10", cpu: 0.01 }, now),
    guest({ type: "lxc", vmid: 311, name: "tailscale-exit", running: true, node: N, memGiB: 0.5, ip: "192.168.50.11", cpu: 0.004, tags: "network" }, now),
  ];
  const storages: DemoStorage[] = [
    { storage: "local", nodes: [N], plugintype: "dir", content: "iso,vztmpl,backup", shared: 0, total: 58 * GiB, base: 14 * GiB, growth: 0, growthT0: now, volumes: [] },
    { storage: "tank", nodes: [N], plugintype: "zfspool", content: "images,rootdir", shared: 0, total: 7.2 * 1024 * GiB, base: 5.9 * 1024 * GiB, growth: 21 * GiB, growthT0: now, volumes: [] },
  ];
  const types: Record<number, GuestType> = { 300: "qemu", 310: "lxc", 311: "lxc" };
  const base: Omit<DemoHost, "x"> = {
    id: "offsite",
    name: "offsite",
    url: "https://192.168.50.2:8006",
    nodes: [node(N, "192.168.50.2", { cpuModel: "Intel Celeron N5105", cpus: 4, memTotal: 16 * GiB, rootTotal: 58 * GiB, bootedAt: now - 2 * DAY }, now)],
    guests,
    storages,
    tasks: history("offsite", N, [300, 310, 311], types, now).sort((a, b) => b.start - a.start),
    protectedVmids: [],
    online: false,
    wol: true,
    rebootRequired: false,
    pid: 0x3c4d5,
  };
  return { ...base, x: seedExtras(base, now) };
}

export const defaultAlertSettings = (): AlertSettings => ({
  guestStopped: { enabled: true },
  taskFailed: { enabled: true, backupsOnly: false },
  storage: { enabled: true, warnPct: 85, critPct: 95 },
  smart: { enabled: true },
  temperature: { enabled: true, threshold: "high" },
  rebootRequired: { enabled: true },
  unreachable: { enabled: true, checks: 3 },
  storageForecast: { enabled: true, warnDays: 14, critDays: 3 },
  backupAge: { enabled: true, days: 2 },
  backupDegraded: { enabled: true },
  notifyResolved: false,
  muted: [],
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
});

function alert(o: Partial<Alert> & Pick<Alert, "id" | "rule" | "title" | "url" | "host">, names: Record<string, string>, now: number): Alert {
  return {
    severity: "warning",
    body: "",
    hostName: names[o.host] ?? o.host,
    firstSeen: now - 3600_000,
    resolvedAt: null,
    ackedAt: null,
    snoozedUntil: null,
    closedBy: null,
    event: false,
    mutable: true,
    subjectLabel: null,
    ...o,
  };
}

function seedAlerts(home: DemoHost, now: number): Alert[] {
  const names = { home: "home", lab: "lab", offsite: "offsite" };
  // Like the server: a failed task's alert leads to the task.
  const failedStart = home.tasks.find((t) => t.type === "qmstart" && t.status !== "OK");
  return [
    alert({ id: "home:guestStopped:lxc/120", rule: "guestStopped", severity: "warning", title: "CT 120 immich is stopped", body: "It is set to start at boot but is not running.", url: "/guests/lxc/120?host=home", host: "home", firstSeen: now - 3 * 86_400_000, subjectLabel: "CT 120 immich" }, names, now),
    alert({ id: "home:taskFailed:104", rule: "taskFailed", severity: "warning", title: "Start VM 104 failed", body: "start failed: QEMU exited with code 1", url: `/tasks/${encodeURIComponent(failedStart?.upid ?? "")}?host=home`, host: "home", firstSeen: now - 3600_000, event: true, subjectLabel: "VM 104 windows-11-ltsc" }, names, now),
    alert({ id: "home:storage:proxmox/local-lvm", rule: "storage", severity: "warning", title: "Storage local-lvm is 83% full", body: "local-lvm on proxmox: 660 GiB of 794 GiB used.", url: "/storage/local-lvm?host=home", host: "home", firstSeen: now - 5 * 86_400_000, subjectLabel: "proxmox/local-lvm" }, names, now),
    alert({ id: "lab:rebootRequired:reboot", rule: "rebootRequired", severity: "warning", title: "lab needs a reboot", body: "A new kernel (6.17.4-1-pve) is installed.", url: "/node?host=lab", host: "lab", firstSeen: now - 2 * 86_400_000, subjectLabel: "reboot" }, names, now),
    alert({ id: "lab:temperature:nvme-pci-0400/Composite", rule: "temperature", severity: "warning", title: "nvme Composite is at 79 °C", body: "Above its high mark of 76 °C on pve2.", url: "/node?host=lab", host: "lab", firstSeen: now - 50 * 60_000, ackedAt: now - 40 * 60_000, subjectLabel: "nvme-pci-0400/Composite" }, names, now),
    alert({ id: "offsite:unreachable", rule: "unreachable", severity: "critical", title: "offsite is unreachable", body: "No answer from https://192.168.50.2:8006 for 3 checks.", url: "/?host=offsite", host: "offsite", firstSeen: now - 9 * 3600_000, mutable: false }, names, now),
    alert({ id: "home:taskFailed:vzdump", rule: "taskFailed", severity: "warning", title: "Backup job failed", body: "job errors", url: "/tasks?host=home", host: "home", firstSeen: now - 9 * 86_400_000, resolvedAt: now - 8 * 86_400_000, event: true, mutable: false }, names, now),
  ];
}

function seedActivity(now: number): ActivityEvent[] {
  const ev = (id: number, ago: number, o: Omit<ActivityEvent, "id" | "ts" | "ok"> & { ok?: boolean }): ActivityEvent => ({
    id,
    ts: now - ago,
    ok: true,
    device: "iPhone Safari",
    session: "d3m0a1",
    ...o,
  });
  return [
    ev(6, 50 * 60_000, { kind: "alert", action: "alert.ack", host: "lab", hostName: "lab", fields: { title: "nvme Composite is at 79 °C" }, summary: "Acknowledged “nvme Composite is at 79 °C” on lab" }),
    ev(5, 3600_000, { kind: "power", action: "guest.start", ok: false, status: 500, host: "home", hostName: "home", node: "proxmox", guest: { type: "qemu", vmid: 104, name: "windows-11-ltsc" }, error: "start failed: QEMU exited with code 1", summary: "Start VM 104 windows-11-ltsc on home failed" }),
    ev(4, 5 * 3600_000, { kind: "power", action: "guest.start", host: "home", hostName: "home", node: "proxmox", guest: { type: "lxc", vmid: 113, name: "paperless-ngx" }, summary: "Started CT 113 paperless-ngx on home" }),
    ev(3, 26 * 3600_000, { kind: "config", action: "guest.config", host: "home", hostName: "home", node: "proxmox", guest: { type: "lxc", vmid: 112, name: "jellyfin" }, fields: { keys: "memory" }, summary: "Changed memory of CT 112 jellyfin on home" }),
    ev(2, 27 * 3600_000, { kind: "auth", action: "signin", fields: { method: "passkey" }, summary: "Signed in with a passkey" }),
    ev(1, 3 * 86_400_000, { kind: "backup", action: "backup.run", host: "home", hostName: "home", node: "proxmox", guest: { type: "lxc", vmid: 112, name: "jellyfin" }, fields: { storage: "local", mode: "snapshot" }, summary: "Backed up CT 112 jellyfin to local on home" }),
  ];
}

export function seedState(now: number, _random: () => number = Math.random): DemoState {
  const home = homeHost(now);
  return {
    schema: SCHEMA,
    createdAt: now,
    hosts: [home, labHost(now), offsiteHost(now)],
    alerts: seedAlerts(home, now),
    alertSettings: defaultAlertSettings(),
    activity: seedActivity(now),
    nextActivityId: 7,
    agents: seedAgents(now),
  };
}
