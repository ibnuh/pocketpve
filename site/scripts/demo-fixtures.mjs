// Demo data for the landing-page screenshots (site/scripts/capture.mjs).
//
// Everything here is invented: an imaginary homelab node called "pve" on 10.20.0.0/24,
// plus two more invented hosts ("Office", "Lab") for the all-hosts screens. Nothing in this file may be copied from a real server. Shapes follow
// the PVE 9 /api2/json responses as unwrapped by the PocketPVE server (docs/app-api.md).
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const now = () => Math.floor(Date.now() / 1000);

export const NODE = "pve";

const FEATURES = { sensors: true, nodeShell: "ssh", upgrade: true, wol: true };
export const hosts = [
  { id: "home", name: "Home lab", pve: { url: "https://pve.lab.example:8006", tokenId: "pocketpve@pve!app" }, node: NODE, protectedVmids: [102], features: FEATURES },
  { id: "office", name: "Office", pve: { url: "https://10.20.0.3:8006", tokenId: "pocketpve@pve!app" }, node: "pve-office", protectedVmids: [], features: { sensors: true, nodeShell: "ssh", upgrade: true } },
  { id: "lab", name: "Lab", pve: { url: "https://10.20.0.4:8006", tokenId: "pocketpve@pve!app" }, node: "pve-lab", protectedVmids: [], features: { sensors: false, nodeShell: "pve", wol: true } },
];

export const me = {
  authenticated: true,
  pve: hosts[0].pve,
  node: NODE,
  protectedVmids: [102],
  readOnly: false,
  features: FEATURES,
  hosts,
  lock: { minutes: 15, locked: false, unlockedUntil: null },
  session: { method: "passkey" },
};

const g = (type, vmid, name, status, o = {}) => {
  const running = status === "running";
  const maxmem = (o.maxmem ?? 2) * GiB;
  const maxdisk = (o.maxdisk ?? 16) * GiB;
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
    maxdisk,
    disk: type === "lxc" ? Math.round(maxdisk * (o.disk ?? 0.35)) : 0,
    uptime: running ? (o.uptime ?? 1_641_600) : 0,
    netin: running ? 8_423_456_789 : 0,
    netout: running ? 2_123_456_789 : 0,
    diskread: running ? 9_876_543_210 : 0,
    diskwrite: running ? 4_234_567_890 : 0,
    ...(o.tags ? { tags: o.tags } : {}),
    ...(o.lock ? { lock: o.lock } : {}),
  };
};

export const guests = [
  g("qemu", 100, "router", "running", { cpu: 0.031, mem: 0.47, maxmem: 4, tags: "10.20.0.1;network", uptime: 5_270_400 }),
  g("qemu", 101, "home-assistant", "running", { cpu: 0.064, mem: 0.71, maxmem: 4, tags: "10.20.0.20;home", uptime: 2_592_000 + 7200 }),
  g("qemu", 102, "docker-host", "running", { cpu: 0.382, mem: 0.84, maxmem: 16, maxcpu: 8, maxdisk: 128, tags: "10.20.0.30;apps", uptime: 86_400 * 6 + 5000 }),
  g("qemu", 103, "nas", "running", { cpu: 0.118, mem: 0.93, maxmem: 8, maxcpu: 4, tags: "10.20.0.10;storage", uptime: 5_270_000 }),
  g("qemu", 104, "win11-lab", "stopped", { maxmem: 16, maxcpu: 8, maxdisk: 96, tags: "lab" }),
  g("lxc", 110, "dns", "running", { cpu: 0.004, mem: 0.22, maxmem: 0.5, maxdisk: 4, tags: "10.20.0.53;network", uptime: 5_260_000 }),
  g("lxc", 111, "reverse-proxy", "running", { cpu: 0.013, mem: 0.34, maxmem: 1, maxdisk: 8, tags: "10.20.0.80;network" }),
  g("lxc", 112, "media", "running", { cpu: 0.871, mem: 0.63, maxmem: 4, maxcpu: 4, maxdisk: 32, disk: 0.58, tags: "10.20.0.96;media", uptime: 86_400 * 9 + 14_000 }),
  g("lxc", 113, "wiki", "running", { cpu: 0.022, mem: 0.69, maxmem: 2, tags: "10.20.0.113;docs" }),
  g("lxc", 114, "passwords", "running", { cpu: 0.002, mem: 0.19, maxmem: 0.5, maxdisk: 4, tags: "10.20.0.114" }),
  g("lxc", 115, "git", "running", { cpu: 0.009, mem: 0.42, maxmem: 1, tags: "10.20.0.115;dev" }),
  g("lxc", 116, "postgres", "running", { cpu: 0.057, mem: 0.58, maxmem: 4, maxdisk: 48, tags: "10.20.0.116;db", lock: "backup" }),
  g("lxc", 117, "grafana", "running", { cpu: 0.016, mem: 0.37, maxmem: 1, tags: "10.20.0.117;monitoring" }),
  g("lxc", 118, "prometheus", "running", { cpu: 0.044, mem: 0.61, maxmem: 2, maxdisk: 32, tags: "10.20.0.118;monitoring" }),
  g("lxc", 119, "status-page", "running", { cpu: 0.006, mem: 0.28, maxmem: 0.5, maxdisk: 4, tags: "10.20.0.119;monitoring" }),
  g("lxc", 120, "photos", "stopped", { maxmem: 6, maxdisk: 64, tags: "media" }),
  g("lxc", 121, "game-server", "stopped", { maxmem: 8, maxdisk: 32, tags: "lab" }),
];

/** `GET /api/guests/find`: the same guests for the search. No `addresses`: the guests here have
 *  theirs as a tag, and a row would show it twice. */
export const guestFind = () => ({
  guests: guests.map(({ type, vmid, name, status, node, tags, template }) => ({ host: "home", type, vmid, name, status, node, tags, template: !!template })),
});

export const storages = [
  { id: `storage/${NODE}/local`, type: "storage", node: NODE, storage: "local", status: "available", plugintype: "dir", content: "iso,vztmpl,backup", shared: 0, disk: 38.4 * GiB, maxdisk: 93.9 * GiB },
  { id: `storage/${NODE}/local-zfs`, type: "storage", node: NODE, storage: "local-zfs", status: "available", plugintype: "zfspool", content: "images,rootdir", shared: 0, disk: 0.912 * 860 * GiB, maxdisk: 860 * GiB },
  { id: `storage/${NODE}/backups`, type: "storage", node: NODE, storage: "backups", status: "available", plugintype: "nfs", content: "backup", shared: 1, disk: 1.34 * 1024 * GiB, maxdisk: 3.58 * 1024 * GiB },
];

export const nodeResource = {
  id: `node/${NODE}`, type: "node", node: NODE, status: "online", level: "",
  cpu: 0.142, maxcpu: 20, mem: 41.8 * GiB, maxmem: 62.6 * GiB, disk: 38.4 * GiB, maxdisk: 93.9 * GiB, uptime: 5_270_745,
};

export const resources = () => [nodeResource, ...guests, ...storages];

export const nodeStatus = {
  cpu: 0.142,
  wait: 0.0034,
  loadavg: ["1.62", "1.88", "1.91"],
  memory: { total: 62.6 * GiB, used: 41.8 * GiB, free: 4.1 * GiB, available: 20.8 * GiB },
  swap: { total: 8 * GiB, used: 196 * MiB, free: 8 * GiB - 196 * MiB },
  rootfs: { total: 93.9 * GiB, used: 38.4 * GiB, free: 55.5 * GiB, avail: 50.7 * GiB },
  cpuinfo: { model: "Intel(R) Core(TM) i5-13500", cores: 14, cpus: 20, sockets: 1, mhz: "2500.000" },
  uptime: 5_270_745,
  pveversion: "pve-manager/9.2.3/0a1b2c3d4e5f6071",
  kversion: "Linux 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC PMX 6.17.2-1",
  "current-kernel": { release: "6.17.2-1-pve", sysname: "Linux", machine: "x86_64", version: "#1 SMP PREEMPT_DYNAMIC" },
  "boot-info": { mode: "efi", secureboot: 0 },
};

const STEP = { hour: 60, day: 1800, week: 10_800, month: 43_200, year: 604_800 };

/** Deterministic, plausible time series (no Math.random: captures must be reproducible). */
export function rrd(timeframe = "hour", kind = "node", seed = 1) {
  const step = STEP[timeframe] ?? 60;
  const t0 = Math.floor(now() / step) * step - 70 * step;
  return Array.from({ length: 70 }, (_, i) => {
    const wob = Math.sin((i + seed * 7) / 5) + 0.4 * Math.cos((i + seed) * 1.7);
    const burst = i > 46 && i < 55 ? 1 : 0;
    const time = t0 + i * step;
    if (kind === "node")
      return {
        time,
        cpu: 0.11 + 0.035 * wob + 0.31 * burst,
        iowait: 0.004 + 0.002 * Math.sin(i / 3),
        loadavg: 1.5 + 0.3 * Math.sin(i / 8) + 1.3 * burst,
        memused: (41 + 1.2 * Math.sin(i / 11)) * GiB,
        memtotal: 62.6 * GiB,
        swapused: 196 * MiB,
        swaptotal: 8 * GiB,
        rootused: 38.4 * GiB,
        roottotal: 93.9 * GiB,
        netin: 2.2e6 + 9e5 * wob + 6e6 * burst,
        netout: 6e5 + 2e5 * wob + 1.4e6 * burst,
      };
    // Grows about 2.4 GiB a day up to today's 784 GiB, like the forecast says.
    if (kind === "storage") return { time, used: Math.max(560 * GiB, 0.912 * 860 * GiB - ((69 - i) * step * 2.4 * GiB) / 86_400 + 0.4 * GiB * wob), total: 860 * GiB };
    return {
      time,
      cpu: 0.34 + 0.11 * wob + 0.42 * burst,
      maxcpu: 4,
      mem: (2.3 + 0.15 * Math.sin(i / 9) + 0.2 * burst) * GiB,
      maxmem: 4 * GiB,
      disk: 18.6 * GiB,
      maxdisk: 32 * GiB,
      netin: 1.4e6 + 5e5 * wob + 4e6 * burst,
      netout: 3.1e6 + 1.1e6 * wob + 9e6 * burst,
      diskread: 2.1e6 + 9e5 * wob,
      diskwrite: 6e5 + 3e5 * wob + 2e6 * burst,
    };
  });
}

const upid = (ago, type, id, user) =>
  `UPID:${NODE}:000${(0x1a2b3 + ago).toString(16).toUpperCase().slice(-5)}:00C0FFEE:${(now() - ago).toString(16).toUpperCase()}:${type}:${id}:${user}:`;
const task = (ago, dur, type, id, status, user = "pocketpve@pve!app") => ({
  upid: upid(ago, type, id, user), node: NODE, type, id, user, pid: 4000 + (ago % 999), pstart: 12_345_678,
  starttime: now() - ago, ...(status ? { endtime: now() - ago + dur, status } : {}),
});

export const tasks = () => [
  task(48, 0, "vzdump", "116", undefined, "root@pam"),
  task(540, 4, "vzstart", "113", "OK"),
  task(2700, 2, "vzsnapshot", "112", "OK"),
  task(4100, 3, "qmstart", "104", "start failed: QEMU exited with code 1"),
  task(7400, 28, "vzshutdown", "120", "OK"),
  task(15_200, 1840, "vzdump", "", "OK", "root@pam"),
  task(31_000, 11, "aptupdate", "", "OK", "root@pam"),
  task(86_400 + 900, 3, "qmsnapshot", "101", "OK"),
  task(86_400 + 15_200, 1790, "vzdump", "", "OK", "root@pam"),
  task(86_400 * 2 + 300, 64, "qmreboot", "101", "OK"),
  task(86_400 * 2 + 15_200, 1812, "vzdump", "", "OK", "root@pam"),
  task(86_400 * 3 + 2000, 5, "vzrollback", "115", "OK"),
];

export const sensors = {
  available: true,
  readings: [
    { chip: "coretemp-isa-0000", label: "Package id 0", temp: 47.0, high: 80, crit: 100 },
    { chip: "nvme-pci-0100", label: "Composite", temp: 39.9, high: 81.8, crit: 84.8 },
    { chip: "nvme-pci-0200", label: "Composite", temp: 42.9, high: 81.8, crit: 84.8 },
  ],
};

// ---- Guest detail (CT 112 "media") -------------------------------------------------------

const snap = (name, ago, description) => ({ name, snaptime: now() - ago, description, ...(name === "pre-upgrade" ? {} : { parent: "pre-upgrade" }) });
export const snapshots = [
  snap("pre-upgrade", 86_400 * 12, "Before the distribution upgrade"),
  snap("before-transcode-cfg", 86_400 * 3 + 4000, "Hardware transcoding off"),
  { name: "current", description: "You are here!", parent: "before-transcode-cfg", running: 1, digest: "0f0e0d0c0b0a09080706050403020100aabbccdd" },
];

const lxcNet = "name=eth0,bridge=vmbr0,firewall=1,gw=10.20.0.1,hwaddr=BC:24:11:00:01:12,ip=10.20.0.96/24,type=veth";
export const guestConfig = (type) =>
  type === "lxc"
    ? {
        arch: "amd64", hostname: "media", ostype: "debian", cores: 4, memory: 4096, swap: 512, onboot: 1, unprivileged: 1,
        features: "nesting=1", rootfs: "local-zfs:subvol-112-disk-0,size=32G", mp0: "/tank/media,mp=/media,ro=1",
        net0: lxcNet, startup: "order=5", tags: "10.20.0.96;media", description: "Media server. Library is a read-only bind mount.\n",
        digest: "0f0e0d0c0b0a09080706050403020100aabbccdd",
      }
    : {
        name: "docker-host", ostype: "l26", cores: 8, sockets: 1, cpu: "host", memory: "16384", balloon: 8192, onboot: 1, agent: "1",
        bios: "ovmf", machine: "q35", scsihw: "virtio-scsi-single", scsi0: "local-zfs:vm-102-disk-1,discard=on,iothread=1,size=128G,ssd=1",
        efidisk0: "local-zfs:vm-102-disk-0,efitype=4m,size=1M", net0: "virtio=BC:24:11:00:01:02,bridge=vmbr0,firewall=1", boot: "order=scsi0",
        serial0: "socket", vga: "std", tags: "10.20.0.30;apps", digest: "00112233445566778899aabbccddeeff00112233",
      };

const T0 = Date.now();
export const guestCurrent = (res) => ({
  ...res,
  // Counters advance between polls so the app can show a rate.
  netin: res.netin + Math.round(((Date.now() - T0) / 1000) * 1.9e6),
  netout: res.netout + Math.round(((Date.now() - T0) / 1000) * 4.2e6),
  diskread: res.diskread + Math.round(((Date.now() - T0) / 1000) * 2.4e6),
  diskwrite: res.diskwrite + Math.round(((Date.now() - T0) / 1000) * 0.7e6),
  cpus: res.maxcpu,
  ha: { managed: 0 },
  pid: 20_112,
  ...(res.type === "lxc" ? { swap: 0, maxswap: 512 * MiB } : { qmpstatus: res.status, agent: 1, "running-qemu": "10.1.2", "running-machine": "pc-q35-10.1" }),
});

export const lxcInterfaces = [
  { name: "lo", hwaddr: "00:00:00:00:00:00", inet: "127.0.0.1/8", inet6: "::1/128" },
  { name: "eth0", hwaddr: "bc:24:11:00:01:12", inet: "10.20.0.96/24", inet6: "fe80::be24:11ff:fe00:112/64" },
];
export const agentInterfaces = {
  result: [
    { name: "lo", "hardware-address": "00:00:00:00:00:00", "ip-addresses": [{ "ip-address": "127.0.0.1", "ip-address-type": "ipv4", prefix: 8 }] },
    { name: "ens18", "hardware-address": "bc:24:11:00:01:02", "ip-addresses": [{ "ip-address": "10.20.0.30", "ip-address-type": "ipv4", prefix: 24 }] },
  ],
};

/** `agent/get-fsinfo` of a VM, one filesystem nearly full. */
const fsEntry = (name, mountpoint, type, total, full) => ({ name, mountpoint, type, "total-bytes": total * GiB, "used-bytes": Math.round(total * GiB * full), disk: [] });
export const agentFsinfo = {
  result: [
    fsEntry("sda2", "/", "ext4", 60, 0.46),
    fsEntry("sda1", "/boot/efi", "vfat", 0.5, 0.12),
    fsEntry("sdb1", "/var/lib/docker", "ext4", 64, 0.93),
    fsEntry("tmpfs", "/run", "tmpfs", 2, 0.01),
  ],
};

const pad2 = (n) => String(n).padStart(2, "0");
const day = (ago) => {
  const d = new Date((now() - ago) * 1000);
  return `${d.getUTCFullYear()}_${pad2(d.getUTCMonth() + 1)}_${pad2(d.getUTCDate())}-02_30_0${ago % 7}`;
};
const backup = (vmid, type, ago, size, o = {}) => ({
  volid: `backups:backup/vzdump-${type}-${vmid}-${day(ago)}.${type === "lxc" ? "tar" : "vma"}.zst`,
  content: "backup", format: type === "lxc" ? "tar.zst" : "vma.zst", subtype: type, vmid, ctime: now() - ago, size: size * GiB,
  ...(o.protected ? { protected: 1 } : {}), ...(o.notes ? { notes: o.notes } : {}),
});
export const storageContent = (storage) => {
  if (storage === "backups")
    return [
      ...[0, 1, 2, 3, 4, 5, 6].map((d) => backup(112, "lxc", 86_400 * d + 15_000, 7.9 - d * 0.11, d === 4 ? { protected: 1, notes: "Known good, keep" } : { notes: "media" })),
      ...[0, 1, 2].map((d) => backup(102, "qemu", 86_400 * d + 14_000, 41.2 - d * 0.4, { notes: "docker-host" })),
      ...[0, 1, 2].map((d) => backup(116, "lxc", 86_400 * d + 13_000, 3.4 - d * 0.02, { notes: "postgres" })),
      ...[0, 1].map((d) => backup(101, "qemu", 86_400 * d + 12_000, 9.6, { notes: "home-assistant" })),
    ];
  if (storage === "local")
    return [
      { volid: "local:iso/debian-13.2.0-amd64-netinst.iso", content: "iso", format: "iso", size: 0.74 * GiB, ctime: now() - 86_400 * 40 },
      { volid: "local:iso/virtio-win-0.1.285.iso", content: "iso", format: "iso", size: 0.71 * GiB, ctime: now() - 86_400 * 90 },
      { volid: "local:iso/Win11_25H2_English_x64.iso", content: "iso", format: "iso", size: 6.9 * GiB, ctime: now() - 86_400 * 60 },
      { volid: "local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst", content: "vztmpl", format: "tzst", size: 0.12 * GiB, ctime: now() - 86_400 * 70 },
      { volid: "local:vztmpl/alpine-3.22-default_20250617_amd64.tar.xz", content: "vztmpl", format: "txz", size: 0.004 * GiB, ctime: now() - 86_400 * 100 },
    ];
  return guests.map((x) => ({
    volid: `local-zfs:${x.type === "lxc" ? "subvol" : "vm"}-${x.vmid}-disk-0`,
    content: x.type === "lxc" ? "rootdir" : "images", format: x.type === "lxc" ? "subvol" : "raw", vmid: x.vmid, size: x.maxdisk,
  }));
};

export const nodeStorages = () =>
  storages.map((s) => ({
    storage: s.storage, type: s.plugintype, content: s.content, shared: s.shared, active: 1, enabled: 1,
    used: s.disk, total: s.maxdisk, avail: s.maxdisk - s.disk, used_fraction: s.disk / s.maxdisk,
  }));

// ---- Node ---------------------------------------------------------------------------------

export const services = [
  ["pveproxy", "PVE API Proxy Server"], ["pvedaemon", "PVE API Daemon"], ["pvestatd", "PVE Status Daemon"],
  ["pve-cluster", "The Proxmox VE cluster filesystem"], ["pve-firewall", "Proxmox VE firewall"], ["pvescheduler", "Proxmox VE scheduler"],
  ["sshd", "OpenSSH server daemon"], ["chrony", "chrony, an NTP client/server"], ["cron", "Regular background program processing daemon"],
  ["postfix", "Postfix Mail Transport Agent"], ["spiceproxy", "PVE SPICE Proxy Server"], ["corosync", "Corosync Cluster Engine"],
].map(([name, desc]) => ({
  name, service: name, desc,
  state: name === "corosync" ? "dead" : "running", "active-state": name === "corosync" ? "inactive" : "active",
  "unit-state": name === "corosync" ? "disabled" : "enabled",
}));

export const disks = [
  { devpath: "/dev/nvme0n1", model: "Samsung SSD 990 PRO 1TB", serial: "DEMO0000000001", size: 1000.2e9, type: "nvme", health: "PASSED", wearout: 97, used: "ZFS", gpt: 1, rpm: 0, vendor: "unknown", wwn: "nvme.demo-01" },
  { devpath: "/dev/nvme1n1", model: "Samsung SSD 990 PRO 1TB", serial: "DEMO0000000002", size: 1000.2e9, type: "nvme", health: "PASSED", wearout: 96, used: "ZFS", gpt: 1, rpm: 0, vendor: "unknown", wwn: "nvme.demo-02" },
  { devpath: "/dev/sda", model: "CT240BX500SSD1", serial: "DEMO0000000003", size: 240.0e9, type: "ssd", health: "PASSED", wearout: 88, used: "BIOS boot", gpt: 1, rpm: 0, vendor: "ATA", wwn: "0xdemo03" },
];

export const smart = {
  health: "PASSED", type: "text",
  text: "SMART/Health Information (NVMe Log 0x02)\nCritical Warning:                   0x00\nTemperature:                        40 Celsius\nAvailable Spare:                    100%\nPercentage Used:                    3%\nPower On Hours:                     9,412\nUnsafe Shutdowns:                   4\nMedia and Data Integrity Errors:    0\n",
};

export const network = [
  { iface: "enp2s0", type: "eth", active: 1, autostart: 1, method: "manual", method6: "manual", priority: 3, families: ["inet"], exists: 1 },
  { iface: "vmbr0", type: "bridge", active: 1, autostart: 1, method: "static", method6: "manual", priority: 4, families: ["inet"], address: "10.20.0.2", netmask: "24", cidr: "10.20.0.2/24", gateway: "10.20.0.1", bridge_ports: "enp2s0", bridge_stp: "off", bridge_fd: "0", bridge_vlan_aware: 1 },
  { iface: "vmbr1", type: "bridge", active: 1, autostart: 1, method: "manual", method6: "manual", priority: 5, families: ["inet"], bridge_ports: "none", bridge_stp: "off", bridge_fd: "0", comments: "Isolated lab network\n" },
];

export const aptUpdates = [
  { Package: "pve-manager", Title: "Proxmox VE virtualization management suite", OldVersion: "9.2.3", Version: "9.2.4", Origin: "Proxmox", Section: "admin", Priority: "optional", Arch: "all" },
  { Package: "qemu-server", Title: "Qemu Server Tools", OldVersion: "9.1.2", Version: "9.1.3", Origin: "Proxmox", Section: "admin", Priority: "optional", Arch: "amd64" },
  { Package: "libssl3t64", Title: "Secure Sockets Layer toolkit - shared libraries", OldVersion: "3.5.4-1", Version: "3.5.4-1+deb13u1", Origin: "Debian", Section: "libs", Priority: "optional", Arch: "amd64" },
  { Package: "openssl", Title: "Secure Sockets Layer toolkit - cryptographic utility", OldVersion: "3.5.4-1", Version: "3.5.4-1+deb13u1", Origin: "Debian", Section: "utils", Priority: "optional", Arch: "amd64" },
];

const jl = (ago, unit, msg) => {
  const d = new Date((now() - ago) * 1000);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  return `${mon} ${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} ${NODE} ${unit}: ${msg}`;
};
export const journal = () => [
  jl(900, "pvedaemon[1412]", "<pocketpve@pve!app> starting task UPID:pve:vzsnapshot:112"),
  jl(898, "pvedaemon[1412]", "<pocketpve@pve!app> end task UPID:pve:vzsnapshot:112 OK"),
  jl(600, "systemd[1]", "Starting pve-daily-update.service - Proxmox VE daily update..."),
  jl(588, "pveupdate[90211]", "<root@pam> starting task UPID:pve:aptupdate"),
  jl(580, "systemd[1]", "Finished pve-daily-update.service - Proxmox VE daily update."),
  jl(320, "smartd[811]", "Device: /dev/nvme0, SMART Usage Attribute: Temperature changed from 41 to 40"),
  jl(120, "pvestatd[1320]", "status update time (1.2 seconds)"),
  jl(48, "pvescheduler[90544]", "<root@pam> starting task UPID:pve:vzdump:116"),
  jl(47, "vzdump[90545]", "INFO: starting new backup job: vzdump 116 --storage backups --mode snapshot"),
  jl(46, "vzdump[90545]", "INFO: Starting Backup of VM 116 (lxc)"),
];

// ---- Task log -----------------------------------------------------------------------------

export const taskLog = () =>
  [
    "INFO: starting new backup job: vzdump 116 --storage backups --mode snapshot --compress zstd",
    "INFO: Starting Backup of VM 116 (lxc)",
    "INFO: status = running",
    "INFO: CT Name: postgres",
    "INFO: including mount point rootfs ('/') in backup",
    "INFO: backup mode: snapshot",
    "INFO: create storage snapshot 'vzdump'",
    "INFO: creating vzdump archive '/mnt/pve/backups/dump/vzdump-lxc-116.tar.zst'",
    "INFO: Total bytes written: 3562434560 (3.4GiB, 141MiB/s)",
  ].map((t, i) => ({ n: i + 1, t }));

// ---- Console ------------------------------------------------------------------------------
// Canned terminal output for the container console (ANSI colours, CRLF line ends).
const G = "\x1b[1;32m", B = "\x1b[1;34m", D = "\x1b[2m", R = "\x1b[0m";
const PS1 = `${G}root@media${R}:${B}~${R}# `;
export const terminal = [
  `${PS1}df -h /media`,
  `${D}Filesystem   Size  Used Avail Use% Mounted on${R}`,
  `tank/media   3.6T  2.1T  1.5T  59% /media`,
  `${PS1}systemctl is-active mediaserver`,
  `${G}active${R}`,
  `${PS1}nproc`,
  `4`,
  `${PS1}ls /etc/mediaserver/`,
  `${B}conf.d${R}  encoding.xml  logging.json  network.xml  system.xml`,
  `${PS1}tail -n 4 /var/log/media.log`,
  `${D}16:58:02${R} [INF] Scan of /media/films finished`,
  `${D}16:58:02${R} [INF] 0 added, 2 updated, 0 removed`,
  `${D}17:01:40${R} [INF] Playback started, direct play`,
  `${D}17:04:11${R} [WRN] Transcode cache at 81%`,
  `${PS1}du -sh /var/cache/mediaserver`,
  `26G\t/var/cache/mediaserver`,
  `${PS1}rm -r /var/cache/mediaserver/old`,
  `${PS1}du -sh /var/cache/mediaserver`,
  `9.1G\t/var/cache/mediaserver`,
  `${PS1}systemctl restart mediaserver`,
  `${PS1}systemctl status mediaserver`,
  `${G}●${R} mediaserver.service - Media server`,
  `   Active: ${G}active (running)${R}; 4s ago`,
  `   Main PID: 48213`,
  `   Tasks: 27, Memory: 312.4M`,
  `${PS1}tail -n 3 /var/log/media.log`,
  `${D}17:09:31${R} [INF] Server started, port 8096`,
  `${D}17:09:32${R} [INF] 3 libraries loaded`,
  `${D}17:09:35${R} [INF] Transcode cache at 28%`,
  `${PS1}vim /etc/mediaserver/enc`,
].join("\r\n");

// ---- Node extras --------------------------------------------------------------------------
export const backupJobs = [
  { id: "backup-0a1b2c3d-nightly", enabled: 1, schedule: "02:30", storage: "backups", mode: "snapshot", compress: "zstd", all: 1, exclude: "104,121", "next-run": now() + 9 * 3600, type: "vzdump", comment: "Nightly, everything", "notes-template": "{{guestname}}", "prune-backups": "keep-daily=7,keep-weekly=4" },
];
export const notBackedUp = [{ vmid: 104, name: "win11-lab", type: "qemu" }, { vmid: 121, name: "game-server", type: "lxc" }];
export const certificates = () => [
  {
    filename: "pve-ssl.pem", subject: "OU=PVE Cluster Node,O=Proxmox Virtual Environment,CN=pve.lab.example",
    issuer: "CN=Proxmox Virtual Environment,OU=demo,O=PVE Cluster Manager CA", san: ["127.0.0.1", "::1", "localhost", "10.20.0.2", "pve", "pve.lab.example"],
    notbefore: now() - 86_400 * 200, notafter: now() + 86_400 * 530, "public-key-type": "rsaEncryption", "public-key-bits": 2048,
    fingerprint: "DE:M0:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:01",
  },
];

// ---- Several hosts: the all-hosts Home, alerts, forecasts ---------------------------------
const ms = () => Date.now();
const DAY = 86_400;

/** The growing pool: 91 % full, about 2.4 GiB a day, full in about four weeks. */
const zfs = storages[1];
const zfsRate = 2.4 * GiB;
const daysTo100 = Math.round((zfs.maxdisk - zfs.disk) / zfsRate);

export const forecast = () => ({
  storages: [
    {
      node: NODE, storage: "local-zfs", trend: "growing", bytesPerDay: zfsRate, at: now() - 600, used: zfs.disk, total: zfs.maxdisk,
      full90At: now() - DAY * 3, full100At: now() + DAY * daysTo100, daysTo90: 0, daysTo100, spanDays: 30, checkedAt: ms() - 20 * 60_000,
    },
    {
      node: NODE, storage: "backups", trend: "growing", bytesPerDay: 21 * GiB, at: now() - 600, used: storages[2].disk, total: storages[2].maxdisk,
      full90At: now() + DAY * 95, full100At: now() + DAY * 112, daysTo90: 95, daysTo100: 112, spanDays: 30, checkedAt: ms() - 20 * 60_000,
    },
    { node: NODE, storage: "local", trend: "steady", bytesPerDay: 0.01 * GiB, at: now() - 600, used: storages[0].disk, total: storages[0].maxdisk, full90At: null, full100At: null, daysTo90: null, daysTo100: null, spanDays: 30, checkedAt: ms() - 20 * 60_000 },
  ],
});

const alert = (o) => ({
  body: "", resolvedAt: null, ackedAt: null, snoozedUntil: null, closedBy: null, event: false, mutable: true, subjectLabel: null, ...o,
});
const A = {
  zfs: alert({ id: "home/storage/pve/local-zfs", rule: "storage", severity: "warning", title: "local-zfs is 91% full", body: "783 GiB of 860 GiB used on pve. At the current rate it is full in about 4 weeks.", url: "/storage/local-zfs?host=home", host: "home", hostName: "Home lab", firstSeen: ms() - 3 * DAY * 1000, subjectLabel: "local-zfs on pve" }),
  start: alert({ id: "home/task/UPID:pve:qmstart:104", rule: "taskFailed", severity: "warning", title: "Start of VM 104 win11-lab failed", body: "start failed: QEMU exited with code 1", url: "/guests/qemu/104?host=home", host: "home", hostName: "Home lab", firstSeen: ms() - 4100 * 1000, event: true, subjectLabel: "VM 104 win11-lab" }),
  lab: alert({ id: "lab/unreachable", rule: "unreachable", severity: "critical", title: "Lab is not answering", body: "No answer from https://10.20.0.4:8006 for 3 checks.", url: "/?host=lab", host: "lab", hostName: "Lab", firstSeen: ms() - 52 * 60_000, mutable: false }),
  reboot: alert({ id: "office/reboot", rule: "rebootRequired", severity: "warning", title: "pve-office needs a reboot", body: "Kernel 6.17.4-1-pve is installed, 6.17.2-1-pve is running.", url: "/node?host=office", host: "office", hostName: "Office", firstSeen: ms() - 2 * DAY * 1000, subjectLabel: "Reboot alerts" }),
  temp: alert({ id: "office/temperature/nvme-pci-0100/Composite", rule: "temperature", severity: "warning", title: "NVMe at 78°C on pve-office", body: "Composite reached its high limit (78°C of 81.8°C).", url: "/node?host=office", host: "office", hostName: "Office", firstSeen: ms() - 5 * 3600 * 1000, ackedAt: ms() - 4 * 3600 * 1000, subjectLabel: "nvme-pci-0100 Composite" }),
  backups: alert({ id: "home/storageForecast/pve/backups", rule: "storageForecast", severity: "warning", title: "backups is full in about 16 weeks", body: "Growing by 21 GiB a day.", url: "/storage/backups?host=home", host: "home", hostName: "Home lab", firstSeen: ms() - DAY * 1000, snoozedUntil: ms() + 6 * DAY * 1000, subjectLabel: "backups on pve" }),
  stopped: alert({ id: "home/guestStopped/lxc/121", rule: "guestStopped", severity: "warning", title: "CT 121 game-server stopped", body: "It stopped without a shutdown task.", url: "/guests/lxc/121?host=home", host: "home", hostName: "Home lab", firstSeen: ms() - 2 * DAY * 1000, resolvedAt: ms() - 2 * DAY * 1000 + 40 * 60_000, subjectLabel: "CT 121 game-server" }),
};

export const alerts = () => ({
  open: [A.lab, A.zfs, A.reboot, A.start],
  acknowledged: [A.temp],
  snoozed: [A.backups],
  recent: [A.stopped],
  checkedAt: ms() - 25_000,
  pveReachable: true,
  hosts: [
    { id: "home", name: "Home lab", reachable: true, checkedAt: ms() - 25_000, open: 2, critical: 0 },
    { id: "office", name: "Office", reachable: true, checkedAt: ms() - 25_000, open: 1, critical: 0 },
    { id: "lab", name: "Lab", reachable: false, checkedAt: ms() - 25_000, open: 1, critical: 1 },
  ],
});

export const alertSettings = () => ({
  guestStopped: { enabled: true },
  taskFailed: { enabled: true, backupsOnly: false },
  storage: { enabled: true, warnPct: 90, critPct: 95 },
  smart: { enabled: true },
  temperature: { enabled: true, threshold: "high" },
  rebootRequired: { enabled: true },
  unreachable: { enabled: true, checks: 3 },
  storageForecast: { enabled: true, warnDays: 30, critDays: 7 },
  backupAge: { enabled: true, days: 2 },
  backupDegraded: { enabled: true },
  notifyResolved: false,
  muted: [],
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
});

const overviewItems = (list) => ({
  open: list.length, critical: list.filter((a) => a.severity === "critical").length,
  items: list.map(({ id, rule, severity, title, url, firstSeen }) => ({ id, rule, severity, title, url, firstSeen })),
});
const officeGuests = [
  { type: "qemu", vmid: 200, name: "file-server", status: "running", cpu: 0.06, mem: 5.1 * GiB, maxmem: 8 * GiB },
  { type: "lxc", vmid: 201, name: "print-server", status: "running", cpu: 0.01, mem: 0.3 * GiB, maxmem: 1 * GiB },
  { type: "lxc", vmid: 202, name: "vpn", status: "running", cpu: 0.02, mem: 0.2 * GiB, maxmem: 0.5 * GiB },
  { type: "qemu", vmid: 203, name: "accounting", status: "running", cpu: 0.11, mem: 3.4 * GiB, maxmem: 4 * GiB },
  { type: "lxc", vmid: 204, name: "backup-proxy", status: "stopped" },
];
export const overview = () => ({
  generatedAt: ms(),
  hosts: [
    {
      id: "home", name: "Home lab", ok: true, node: NODE, cpu: nodeStatus.cpu,
      mem: { used: nodeStatus.memory.used, total: nodeStatus.memory.total }, rootfs: { used: nodeStatus.rootfs.used, total: nodeStatus.rootfs.total },
      uptime: nodeStatus.uptime, guests: { running: guests.filter((x) => x.status === "running").length, total: guests.length }, nodes: { online: 1, total: 1 },
      guestList: guests.map(({ type, vmid, name, status, cpu, mem, maxmem }) => ({ type, vmid, name, status, cpu, mem, maxmem })),
      alerts: overviewItems([A.zfs, A.start]), rebootRequired: false,
      storages: [{ storage: "local-zfs", node: NODE, used: zfs.disk, total: zfs.maxdisk }], stoppedOnboot: [],
      soonestFull: { storage: "local-zfs", node: NODE, daysTo100, full100At: now() + DAY * daysTo100, bytesPerDay: zfsRate },
    },
    {
      id: "office", name: "Office", ok: true, node: "pve-office", cpu: 0.061,
      mem: { used: 14.2 * GiB, total: 31.2 * GiB }, rootfs: { used: 21.7 * GiB, total: 67.8 * GiB }, uptime: 86_400 * 23 + 4000,
      guests: { running: 4, total: 5 }, nodes: { online: 1, total: 1 }, guestList: officeGuests,
      alerts: overviewItems([A.reboot]), rebootRequired: true, storages: [], stoppedOnboot: [{ type: "lxc", vmid: 204, name: "backup-proxy" }], soonestFull: null,
    },
    { id: "lab", name: "Lab", ok: false, error: "Proxmox is unreachable (connect ETIMEDOUT 10.20.0.4:8006)", wol: true, alerts: overviewItems([A.lab]) },
  ],
});

export const rebootRequired = () => ({
  available: true, required: true, source: "ssh", flag: true, packages: ["libssl3t64", "proxmox-kernel-6.17.4-1-pve-signed"],
  runningKernel: "6.17.2-1-pve", newestKernel: "6.17.4-1-pve", kernelPending: true, checkedAt: ms() - 40_000,
});

export const nodeConfig = { description: "Main homelab node. UPS on the rack, WoL on enp2s0.\n", digest: "0f0e0d0c0b0a09080706050403020100aabbccdd" };

export const security = () => ({
  rpId: "pocketpve.lab.example", method: "passkey", require2fa: false, passwordLogin: "password+totp",
  passkeys: [
    { id: "pk-1", name: "Pixel phone", createdAt: ms() - 40 * DAY * 1000, lastUsedAt: ms() - 3600_000, rpId: "pocketpve.lab.example", origin: "https://pocketpve.lab.example", backedUp: true },
    { id: "pk-2", name: "Laptop", createdAt: ms() - 12 * DAY * 1000, lastUsedAt: ms() - 2 * DAY * 1000, rpId: "pocketpve.lab.example", origin: "https://pocketpve.lab.example", backedUp: true },
  ],
  totp: { enabled: true, enabledAt: ms() - 40 * DAY * 1000, recoveryCodesLeft: 9 },
  user: null, oidc: null,
});

const ev = (id, ago, kind, action, summary, o = {}) => ({ id, ts: ms() - ago * 1000, kind, action, ok: true, host: "home", hostName: "Home lab", device: "Android Chrome", session: "a1b2", summary, ...o });
export const activity = () => ({
  enabled: true,
  nextBefore: null,
  events: [
    ev(9, 300, "backup", "guest.snapshot", "Took snapshot pre-update of CT 112 media on Home lab", { guest: { type: "lxc", vmid: 112, name: "media" } }),
    ev(8, 900, "console", "console.open", "Opened the console of CT 112 media on Home lab", { guest: { type: "lxc", vmid: 112, name: "media" }, durationS: 412 }),
    ev(7, 3600, "power", "guest.reboot", "Rebooted VM 101 home-assistant on Home lab", { guest: { type: "qemu", vmid: 101, name: "home-assistant" } }),
    ev(6, 4100, "power", "guest.start", "Could not start VM 104 win11-lab on Home lab", { ok: false, guest: { type: "qemu", vmid: 104, name: "win11-lab" }, error: "start failed: QEMU exited with code 1" }),
    ev(5, 7200, "config", "guest.config", "Changed memory of CT 116 postgres on Home lab", { guest: { type: "lxc", vmid: 116, name: "postgres" } }),
    ev(4, 9000, "alert", "alert.snooze", "Snoozed backups is full in about 16 weeks for 1 week"),
    ev(3, 30_000, "auth", "auth.login", "Signed in with a passkey", { ip: "10.20.0.150", method: "passkey" }),
    ev(2, 90_000, "settings", "wol.send", "Sent Wake-on-LAN to Lab", { host: "lab", hostName: "Lab" }),
    ev(1, 100_000, "power", "guest.shutdown", "Shut down CT 120 photos on Home lab", { guest: { type: "lxc", vmid: 120, name: "photos" } }),
  ],
});

// ---- Guest firewall (CT 112 "media") ------------------------------------------------------
const FD = "0123456789abcdef0123456789abcdef01234567";
export const firewallOptions = { enable: 1, policy_in: "DROP", policy_out: "ACCEPT", log_level_in: "nolog", digest: FD };
export const firewallRules = [
  { pos: 0, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/admins", comment: "SSH from the admin laptops", enable: 1, digest: FD },
  { pos: 1, type: "in", action: "ACCEPT", proto: "tcp", dport: "8096", source: "10.20.0.0/24", comment: "Media server from the LAN", enable: 1, digest: FD },
  { pos: 2, type: "in", action: "DROP", source: "+blocked", comment: "Blocked addresses", enable: 1, log: "info", digest: FD },
  { pos: 3, type: "in", action: "DROP", proto: "udp", dport: "1900", comment: "No DLNA discovery from other networks", enable: 1, digest: FD },
  { pos: 4, type: "out", action: "REJECT", dest: "192.0.2.0/24", comment: "Keep it off the guest Wi-Fi", enable: 0, digest: FD },
  { pos: 5, type: "in", action: "ACCEPT", proto: "icmp", "icmp-type": "echo-request", enable: 1, digest: FD },
];
export const firewallAliases = [{ name: "nas", cidr: "10.20.0.10", comment: "NAS VM", digest: FD }];
export const firewallIpsets = [{ name: "blocked", comment: "Blocked from the firewall log", digest: FD }];
export const firewallIpsetEntries = [{ cidr: "198.51.100.23", comment: "Port scan", digest: FD }, { cidr: "203.0.113.0/24", digest: FD }];
export const firewallRefs = [
  { type: "alias", name: "nas", ref: "nas", scope: "guest", comment: "NAS VM" },
  { type: "ipset", name: "blocked", ref: "+blocked", scope: "guest" },
  { type: "ipset", name: "admins", ref: "+dc/admins", scope: "dc", comment: "Admin laptops" },
];
export const firewallMacros = [["SSH", "Secure Shell traffic"], ["HTTP", "Hypertext Transfer Protocol"], ["HTTPS", "Hypertext Transfer Protocol secure"], ["DNS", "Domain Name System traffic"], ["Ping", "ICMP echo request"]].map(([macro, descr]) => ({ macro, descr }));

// ---- Backup coverage (GET /api/backups, docs/app-api.md#backup-coverage) -------------------
/** Every guest's newest backup on the NFS share, two guests excluded from the nightly job,
 *  one stale, one with a bind mount left out, and one orphan from a deleted guest. */
export const backupCoverage = () => {
  const t = now();
  const jobId = backupJobs[0].id;
  const list = guests.map((g) => {
    const excluded = g.vmid === 104 || g.vmid === 121;
    const stale = excluded || g.vmid === 120;
    const at = stale ? (excluded ? null : t - DAY * 4 - 3600) : t - 7 * 3600 - (g.vmid % 7) * 300;
    const size = Math.round((g.maxdisk / GiB) * 0.18 * GiB);
    return {
      vmid: g.vmid, type: g.type, name: g.name, node: NODE, template: false,
      last: at ? { at, size, storage: "backups", node: NODE, volid: `backups:backup/vzdump-${g.type}-${g.vmid}-demo.tar.zst` } : null,
      lastAttempt: at ? { at, ok: true, upid: null } : null,
      count: at ? 7 : 0, bytes: at ? size * 7 : 0, storages: at ? ["backups"] : [], copies: at ? 1 : 0,
      jobs: excluded ? [] : [jobId], excludedBy: excluded ? [jobId] : [],
      excludedVolumes: g.vmid === 112 ? [{ id: "112:mp0", name: "/tank/media", reason: "not a volume" }] : [],
      stale, unread: false, unknown: false, jobUnknown: false, noJob: excluded, singleCopy: !!at, onDegradedOnly: false, ageDays: at ? Math.floor((t - at) / DAY) : null, skipped: false,
    };
  });
  const runs = [0, 1, 2, 3].map((d) => ({
    upid: `UPID:${NODE}:000B0000:00C0FFEE:${(t - DAY * d - 7 * 3600).toString(16).toUpperCase()}:vzdump::root@pam:`,
    node: NODE, starttime: t - DAY * d - 7 * 3600, endtime: t - DAY * d - 7 * 3600 + 2400, status: "OK", user: "root@pam", ok: true, vmid: null, failed: [], guests: 14,
  }));
  return {
    checkedAt: ms() - 3 * 60_000, staleDays: 2, complete: true, unreadPools: [], deviceNote: null, failStreak: 0,
    summary: { guests: list.length, skipped: 0, stale: list.filter((g) => g.stale).length, unknown: 0, noJob: 2, singleCopy: list.filter((g) => g.singleCopy).length, onDegradedOnly: 0, orphans: 1, orphanBytes: 6.2 * GiB },
    guests: list,
    orphans: [{ vmid: 109, volumes: [{ volid: "backups:backup/vzdump-lxc-109-demo.tar.zst", size: 6.2 * GiB, ctime: t - DAY * 40, protected: false }], bytes: 6.2 * GiB, last: t - DAY * 40 }],
    storages: [
      { storage: "backups", node: NODE, type: "nfs", content: ["backup"], allowsBackup: true, shared: true, disabled: false, backups: 98, bytes: 1.34 * 1024 * GiB, device: null, degraded: false, sameDeviceAs: [], readable: true },
      { storage: "local", node: NODE, type: "dir", path: "/var/lib/vz", content: ["iso", "vztmpl", "backup"], allowsBackup: true, shared: false, disabled: false, backups: 0, bytes: 0, device: { source: "/dev/mapper/pve-root", disks: [{ devpath: "/dev/nvme0n1", serial: "DEMO0001", model: "Example NVMe 1TB", health: "PASSED", problems: [] }] }, degraded: false, sameDeviceAs: [], readable: true },
    ],
    runs,
  };
};

// ---- Notification channels (GET /api/alerts/channels) ------------------------------------
const channel = (kind, name, o = {}) => ({ kind, name, enabled: false, minSeverity: "warning", sendResolved: false, secrets: {}, missing: [], last: null, ...o });
export const channels = () => ({
  appUrl: "https://pocketpve.example.lan",
  channels: [
    channel("ntfy", "ntfy", { enabled: true, server: "https://ntfy.sh", topic: "pve-demo-0a1b2c3d4e5f", secrets: { token: false }, last: { at: ms() - 2 * 3600_000, ok: true } }),
    channel("telegram", "Telegram", { secrets: { botToken: false }, missing: ["secrets.botToken", "chatId"] }),
    channel("gotify", "Gotify", { secrets: { token: false }, missing: ["url", "secrets.token"] }),
    channel("email", "Email", { enabled: true, minSeverity: "critical", host: "mail.example.lan", port: 587, tls: "starttls", from: "PocketPVE <pve@example.lan>", to: ["admin@example.lan"], secrets: { password: true }, last: { at: ms() - DAY * 1000, ok: true } }),
    channel("webhook", "Webhook", { secrets: { header: false, signingKey: false }, missing: ["url"] }),
  ],
  summary: { enabled: true, time: "08:00", channels: ["email"], lastDate: null, last: null },
  ping: { enabled: true, lan: false, urlSet: true, target: "https://hc-ping.com", last: { at: ms() - 40_000, ok: true } },
});
