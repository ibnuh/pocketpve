// Mock PVE data for web/scripts/shots.mjs (--mock). Shapes follow PVE 9 /api2/json.
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const now = () => Math.floor(Date.now() / 1000);

export const NODE = "proxmox";

export const me = {
  authenticated: true,
  pve: { url: "https://10.20.0.2:8006", tokenId: "root@pam!pocketpve" },
  node: NODE,
  protectedVmids: [103],
  readOnly: false,
  features: { sensors: true },
};

const g = (type, vmid, name, status, o = {}) => {
  const running = status === "running";
  const maxmem = (o.maxmem ?? 2) * GiB;
  return {
    id: `${type}/${vmid}`,
    type,
    node: NODE,
    vmid,
    name,
    status,
    template: 0,
    maxcpu: o.maxcpu ?? 2,
    cpu: running ? (o.cpu ?? 0.01) : 0,
    maxmem,
    mem: running ? Math.round(maxmem * (o.mem ?? 0.4)) : 0,
    maxdisk: (o.maxdisk ?? 16) * GiB,
    disk: type === "lxc" ? Math.round((o.maxdisk ?? 16) * GiB * 0.35) : 0,
    uptime: running ? (o.uptime ?? 1_054_321) : 0,
    netin: running ? 123_456_789 : 0,
    netout: running ? 23_456_789 : 0,
    diskread: running ? 9_876_543_210 : 0,
    diskwrite: running ? 1_234_567_890 : 0,
    ...(o.tags ? { tags: o.tags } : {}),
    ...(o.lock ? { lock: o.lock } : {}),
  };
};

export const guests = [
  g("qemu", 100, "opnsense", "running", { cpu: 0.034, mem: 0.52, maxmem: 4, tags: "10.20.0.1;network", uptime: 3_912_000 }),
  g("qemu", 101, "homeassistant", "running", { cpu: 0.071, mem: 0.78, maxmem: 4, tags: "10.20.0.120;home" }),
  g("qemu", 103, "devbox", "running", { cpu: 0.412, mem: 0.88, maxmem: 16, maxcpu: 8, tags: "10.20.0.146;dev", uptime: 86_400 * 3 + 4000 }),
  g("qemu", 104, "windows-11-ltsc-gaming-passthrough-test", "stopped", { maxmem: 16, maxcpu: 8, maxdisk: 512, tags: "gpu" }),
  g("qemu", 105, "truenas", "running", { cpu: 0.122, mem: 0.96, maxmem: 8, maxcpu: 4, tags: "10.20.0.10;storage" }),
  g("lxc", 110, "pihole", "running", { cpu: 0.004, mem: 0.21, maxmem: 0.5, tags: "10.20.0.53;network;dns" }),
  g("lxc", 111, "nginx-proxy-manager", "running", { cpu: 0.012, mem: 0.33, maxmem: 1, tags: "10.20.0.80;network" }),
  g("lxc", 112, "streamer", "running", { cpu: 0.873, mem: 0.64, maxmem: 4, maxcpu: 4, tags: "10.20.0.96;media" }),
  g("lxc", 113, "wiki", "running", { cpu: 0.021, mem: 0.71, maxmem: 2, tags: "10.20.0.113;docs" }),
  g("lxc", 114, "vaultwarden", "running", { cpu: 0.002, mem: 0.18, maxmem: 0.5, tags: "10.20.0.114" }),
  g("lxc", 115, "gitea", "running", { cpu: 0.008, mem: 0.41, maxmem: 1, tags: "10.20.0.115;dev" }),
  g("lxc", 116, "postgres", "running", { cpu: 0.055, mem: 0.57, maxmem: 4, tags: "10.20.0.116;db", lock: "backup" }),
  g("lxc", 117, "grafana", "running", { cpu: 0.015, mem: 0.38, maxmem: 1, tags: "10.20.0.117;monitoring" }),
  g("lxc", 118, "prometheus", "running", { cpu: 0.043, mem: 0.62, maxmem: 2, tags: "10.20.0.118;monitoring" }),
  g("lxc", 119, "uptime-kuma", "running", { cpu: 0.006, mem: 0.29, maxmem: 0.5, tags: "10.20.0.119;monitoring" }),
  g("lxc", 120, "photos", "stopped", { maxmem: 6, maxdisk: 384, tags: "media" }),
  g("lxc", 121, "minecraft", "stopped", { maxmem: 8 }),
  { id: "lxc/122", type: "lxc", node: NODE, vmid: 122, status: "stopped" }, // sparse row: no name, no numbers
];

export const storages = [
  { id: `storage/${NODE}/local`, type: "storage", node: NODE, storage: "local", status: "available", plugintype: "dir", content: "iso,vztmpl,backup", shared: 0, disk: 41.2 * GiB, maxdisk: 93.9 * GiB },
  { id: `storage/${NODE}/local-lvm`, type: "storage", node: NODE, storage: "local-lvm", status: "available", plugintype: "lvmthin", content: "images,rootdir", shared: 0, disk: 0.931 * 794 * GiB, maxdisk: 794 * GiB },
  { id: `storage/${NODE}/backup-nas`, type: "storage", node: NODE, storage: "backup-nas", status: "available", plugintype: "nfs", content: "backup", shared: 1, disk: 1.21 * 1024 * GiB, maxdisk: 3.58 * 1024 * GiB },
];

export const nodeStorages = () =>
  storages.map((s) => ({
    storage: s.storage, type: s.plugintype, content: s.content, shared: s.shared, active: 1, enabled: 1,
    used: s.disk, total: s.maxdisk, avail: s.maxdisk - s.disk, used_fraction: s.disk / s.maxdisk,
  }));

/** The guest disks of local-lvm, together larger than the thin pool they are on. */
export const storageContent = (storage) =>
  storage !== "local-lvm"
    ? []
    : guests
        .filter((x) => x.maxdisk)
        .map((x) => ({ volid: `local-lvm:vm-${x.vmid}-disk-0`, content: x.type === "lxc" ? "rootdir" : "images", format: "raw", vmid: x.vmid, size: x.maxdisk }));

export const nodeResource = {
  id: `node/${NODE}`, type: "node", node: NODE, status: "online", level: "",
  cpu: 0.137, maxcpu: 16, mem: 44.1 * GiB, maxmem: 62.7 * GiB, disk: 41.2 * GiB, maxdisk: 93.9 * GiB, uptime: 3_912_345,
};

export const resources = (list = guests) => [nodeResource, ...list, ...storages, { id: "sdn/proxmox/localnetwork", type: "sdn", node: NODE, sdn: "localnetwork", status: "ok" }];

export function manyGuests(n = 300) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const type = i % 4 === 0 ? "qemu" : "lxc";
    const running = i % 5 !== 0;
    out.push(
      g(type, 200 + i, `svc-${String(i).padStart(3, "0")}-${["api", "worker", "cache", "db", "edge"][i % 5]}`, running ? "running" : "stopped", {
        cpu: ((i * 37) % 100) / 100,
        mem: ((i * 53) % 100) / 100,
        tags: `10.0.${Math.floor(i / 250)}.${i % 250};${["prod", "stage", "lab"][i % 3]}`,
      }),
    );
  }
  return out;
}

export const nodeStatus = {
  cpu: 0.137,
  wait: 0.0031,
  loadavg: ["1.84", "2.02", "1.97"],
  memory: { total: 62.7 * GiB, used: 44.1 * GiB, free: 3.2 * GiB, available: 18.6 * GiB },
  swap: { total: 8 * GiB, used: 312 * MiB, free: 8 * GiB - 312 * MiB },
  rootfs: { total: 93.9 * GiB, used: 41.2 * GiB, free: 52.7 * GiB, avail: 47.9 * GiB },
  cpuinfo: { model: "AMD Ryzen 7 5700G with Radeon Graphics", cores: 8, cpus: 16, sockets: 1, mhz: "3800.000" },
  uptime: 3_912_345,
  pveversion: "pve-manager/9.2.3/8f1b2c3d4e5f6a7b",
  kversion: "Linux 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC PMX 6.17.2-1 (2026-10-21T08:02Z)",
  "current-kernel": { release: "6.17.2-1-pve", sysname: "Linux", machine: "x86_64", version: "#1 SMP PREEMPT_DYNAMIC" },
};

export function rrd() {
  const t0 = now() - 70 * 60;
  return Array.from({ length: 70 }, (_, i) => {
    if (i === 30 || i === 31) return { time: t0 + i * 60 }; // gap
    return {
      time: t0 + i * 60,
      cpu: 0.1 + 0.06 * Math.sin(i / 5) + (i > 50 && i < 58 ? 0.35 : 0) + 0.02 * Math.cos(i * 1.7),
      iowait: 0.004 + 0.003 * Math.sin(i / 3),
      loadavg: 1.6 + 0.5 * Math.sin(i / 8) + (i > 50 && i < 60 ? 1.4 : 0),
      memused: (43 + 1.5 * Math.sin(i / 11)) * GiB,
      memtotal: 62.7 * GiB,
    };
  });
}

const upid = (ago, type, id, user = "root@pam") =>
  `UPID:${NODE}:0000${(4096 + ago).toString(16).toUpperCase()}:00ABCDEF:${(now() - ago).toString(16).toUpperCase()}:${type}:${id}:${user}:`;
const task = (ago, dur, type, id, status, user = "root@pam") => ({
  upid: upid(ago, type, id, user), node: NODE, type, id, user,
  starttime: now() - ago, ...(status ? { endtime: now() - ago + dur, status } : {}),
});

export const tasks = () => [
  task(40, 0, "vzdump", "116", undefined, "root@pam"),
  task(600, 4, "vzstart", "113", "OK", "root@pam!pocketpve"),
  task(3600, 2, "qmstart", "104", "start failed: QEMU exited with code 1", "root@pam!pocketpve"),
  task(7200, 30, "vzshutdown", "120", "OK"),
  task(14_000, 1900, "vzdump", "", "job errors"),
  task(30_000, 12, "aptupdate", "", "OK"),
  task(86_400 * 2, 3, "vzsnapshot", "115", "unable to create snapshot: volume group full (local-lvm)"),
  task(86_400 * 3, 70, "qmreboot", "101", "OK"),
];

export const sensors = {
  available: true,
  readings: [
    { chip: "k10temp-pci-00c3", label: "Tctl", temp: 54.6, crit: 95 },
    { chip: "nvme-pci-0100", label: "Composite", temp: 41.9, high: 81.8, crit: 84.8 },
  ],
};

/** A VM's `agent/network-get-interfaces` and `agent/get-fsinfo`. VM 105 has no guest agent. */
export const NO_AGENT_VMID = 105;
export const agentInterfaces = {
  result: [{ name: "ens18", "hardware-address": "bc:24:11:00:01:01", "ip-addresses": [{ "ip-address": "192.0.2.30", "ip-address-type": "ipv4", prefix: 24 }] }],
};
const fsEntry = (name, mountpoint, type, total, full) => ({ name, mountpoint, type, "total-bytes": total * GiB, "used-bytes": Math.round(total * GiB * full), disk: [] });
export const agentFsinfo = {
  result: [
    fsEntry("sda2", "/", "ext4", 60, 0.46),
    fsEntry("sda1", "/boot/efi", "vfat", 0.5, 0.12),
    fsEntry("sdb1", "/var/lib/docker", "ext4", 100, 0.94),
    fsEntry("sdc1", "/srv/media", "xfs", 500, 0.78),
    fsEntry("sdd1", "/mnt/backups/offsite/weekly-archive-of-the-whole-lab", "ext4", 200, 0.31),
    fsEntry("sde1", "/var/lib/postgresql/17/main/pg_tblspc/analytics", "ext4", 40, 0.22),
    fsEntry("sdf1", "/opt", "ext4", 20, 0.05),
    fsEntry("tmpfs", "/run", "tmpfs", 2, 0.01),
    fsEntry("loop0", "/snap/core22/1122", "squashfs", 0.07, 1),
  ],
};
