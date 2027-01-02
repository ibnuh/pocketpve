// Mock PVE data for a 3-node cluster with HA and Ceph (web/scripts/shots-cluster.mjs).
// Shapes follow the PVE 9 API schema (apidoc.js); where a standalone PVE 9.2 could answer
// (cluster/status, ha/status/current, the migrate prechecks) the shape was copied from it.
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const now = () => Math.floor(Date.now() / 1000);

export const LOCAL = "pve1";
export const NODES = ["pve1", "pve2", "pve3"];
export const CLUSTER = "homelab";

export const me = {
  authenticated: true,
  pve: { url: "https://10.20.0.11:8006", tokenId: "root@pam!pocketpve" },
  node: LOCAL,
  protectedVmids: [103],
  readOnly: false,
  features: { sensors: true, nodeShell: "ssh", upgrade: true, wol: false },
  hosts: [
    {
      id: "home",
      name: "homelab",
      pve: { url: "https://10.20.0.11:8006", tokenId: "root@pam!pocketpve" },
      node: LOCAL,
      protectedVmids: [103],
      features: { sensors: true, nodeShell: "ssh", upgrade: true, wol: false },
    },
  ],
};

const nodeRes = (node, o = {}) => ({
  id: `node/${node}`,
  type: "node",
  node,
  status: "online",
  level: "",
  cpu: 0.12,
  maxcpu: 16,
  mem: 40 * GiB,
  maxmem: 64 * GiB,
  disk: 30 * GiB,
  maxdisk: 94 * GiB,
  uptime: 1_900_000,
  ...o,
});

const g = (type, vmid, node, name, status, o = {}) => {
  const running = status === "running";
  const maxmem = (o.maxmem ?? 2) * GiB;
  return {
    id: `${type}/${vmid}`,
    type,
    node,
    vmid,
    name,
    status,
    template: 0,
    maxcpu: o.maxcpu ?? 2,
    cpu: running ? (o.cpu ?? 0.02) : 0,
    maxmem,
    mem: running ? Math.round(maxmem * (o.mem ?? 0.4)) : 0,
    maxdisk: (o.maxdisk ?? 32) * GiB,
    disk: 0,
    uptime: running ? 500_000 : 0,
    netin: 0,
    netout: 0,
    diskread: 0,
    diskwrite: 0,
    ...(o.tags ? { tags: o.tags } : {}),
    ...(o.hastate ? { hastate: o.hastate } : {}),
  };
};

export const guests = [
  g("qemu", 100, "pve1", "web", "running", { hastate: "started", tags: "prod" }),
  g("qemu", 101, "pve1", "gpu-desktop", "running", { maxmem: 16, cpu: 0.3 }),
  g("qemu", 103, "pve1", "pocketpve", "running", {}),
  g("qemu", 104, "pve2", "db", "running", { hastate: "started", maxmem: 8, cpu: 0.21 }),
  g("qemu", 105, "pve3", "backup-test", "stopped", {}),
  g("lxc", 110, "pve1", "pihole", "running", { hastate: "started", maxmem: 0.5 }),
  g("lxc", 111, "pve2", "grafana", "running", { maxmem: 1 }),
  g("lxc", 112, "pve3", "streamer", "running", { maxmem: 4, cpu: 0.6 }),
  g("lxc", 113, "pve3", "old-wiki", "stopped", { hastate: "stopped" }),
];

const st = (node, storage, plugintype, o = {}) => ({
  id: `storage/${node}/${storage}`,
  type: "storage",
  node,
  storage,
  status: "available",
  plugintype,
  shared: 0,
  content: "images,rootdir",
  disk: 100 * GiB,
  maxdisk: 400 * GiB,
  ...o,
});

export const storages = NODES.flatMap((n) => [
  st(n, "local", "dir", { content: "iso,vztmpl,backup", disk: 20 * GiB, maxdisk: 94 * GiB }),
  st(n, "local-lvm", "lvmthin", { disk: (n === "pve2" ? 340 : 120) * GiB }),
  st(n, "ceph-vm", "rbd", { shared: 1, disk: 1.4 * 1024 * GiB, maxdisk: 5.2 * 1024 * GiB }),
  st(n, "cephfs", "cephfs", { shared: 1, content: "iso,vztmpl,backup", disk: 210 * GiB, maxdisk: 5.2 * 1024 * GiB }),
]);
// pve3 has an extra local ZFS pool that the others lack.
storages.push(st("pve3", "local-zfs", "zfspool", { disk: 60 * GiB, maxdisk: 900 * GiB }));

export const resources = (o = {}) => [
  nodeRes("pve1", { cpu: 0.18 }),
  nodeRes("pve2", { cpu: 0.42, mem: 55 * GiB }),
  o.pve3Offline ? { id: "node/pve3", type: "node", node: "pve3", status: "offline" } : nodeRes("pve3", { cpu: 0.07, mem: 20 * GiB }),
  ...guests,
  ...storages,
];

export const clusterStatus = (o = {}) => [
  { type: "cluster", id: "cluster", name: CLUSTER, nodes: 3, quorate: 1, version: 7 },
  { type: "node", id: "node/pve1", name: "pve1", nodeid: 1, ip: "10.20.0.11", local: 1, online: 1, level: "" },
  { type: "node", id: "node/pve2", name: "pve2", nodeid: 2, ip: "10.20.0.12", local: 0, online: 1, level: "" },
  { type: "node", id: "node/pve3", name: "pve3", nodeid: 3, ip: "10.20.0.13", local: 0, online: o.pve3Offline ? 0 : 1, level: "" },
];

export const nodeStatus = (node) => ({
  cpu: node === "pve2" ? 0.42 : 0.18,
  wait: 0.002,
  loadavg: ["1.20", "1.05", "0.98"],
  memory: { total: 64 * GiB, used: (node === "pve2" ? 55 : 40) * GiB, free: 10 * GiB, available: 20 * GiB },
  swap: { total: 8 * GiB, used: 100 * MiB, free: 8 * GiB - 100 * MiB },
  rootfs: { total: 94 * GiB, used: 30 * GiB, free: 64 * GiB, avail: 60 * GiB },
  cpuinfo: { model: "AMD EPYC 4344P 8-Core Processor", cores: 8, cpus: 16, sockets: 1, mhz: "3800.000" },
  uptime: 1_900_000,
  pveversion: "pve-manager/9.2.3/8f1b2c3d4e5f6a7b",
  kversion: "Linux 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC",
  "current-kernel": { release: "6.17.2-1-pve", sysname: "Linux", machine: "x86_64" },
  "boot-info": { mode: "efi", secureboot: 0 },
});

export function rrd() {
  const t0 = now() - 70 * 60;
  return Array.from({ length: 70 }, (_, i) => ({
    time: t0 + i * 60,
    cpu: 0.15 + 0.05 * Math.sin(i / 5),
    iowait: 0.003,
    loadavg: 1.1 + 0.3 * Math.sin(i / 8),
    memused: (40 + Math.sin(i / 11)) * GiB,
    memtotal: 64 * GiB,
  }));
}

export const haStatus = [
  { id: "quorum", type: "quorum", quorate: 1, status: "OK", node: "pve1" },
  { id: "master", type: "master", node: "pve2", status: "pve2 (active, Fri Nov 20 00:53:20 2026)", timestamp: 1763600000 },
  { id: "lrm:pve1", type: "lrm", node: "pve1", status: "pve1 (active, watchdog active, Fri Nov 20 00:53:20 2026)", timestamp: 1763600000 },
  { id: "lrm:pve2", type: "lrm", node: "pve2", status: "pve2 (active, watchdog active, Fri Nov 20 00:53:20 2026)", timestamp: 1763600000 },
  { id: "lrm:pve3", type: "lrm", node: "pve3", status: "pve3 (idle, watchdog standby, Fri Nov 20 00:53:20 2026)", timestamp: 1763600000 },
  { id: "service:vm:100", type: "service", sid: "vm:100", node: "pve1", state: "started", request_state: "started", crm_state: "started", status: "started", max_restart: 1, max_relocate: 1 },
  { id: "service:vm:104", type: "service", sid: "vm:104", node: "pve2", state: "started", request_state: "started", crm_state: "started", status: "started" },
  { id: "service:ct:110", type: "service", sid: "ct:110", node: "pve1", state: "started", request_state: "started", crm_state: "started", status: "started" },
  { id: "service:ct:113", type: "service", sid: "ct:113", node: "pve3", state: "stopped", request_state: "stopped", crm_state: "stopped", status: "stopped" },
  { id: "fencing", type: "fencing", node: "pve2", "armed-state": "armed", status: "armed" },
];

export const haResources = [
  { sid: "vm:100", type: "vm", state: "started", max_restart: 1, max_relocate: 1, digest: "x" },
  { sid: "vm:104", type: "vm", state: "started", comment: "primary database", digest: "x" },
  { sid: "ct:110", type: "ct", state: "started", digest: "x" },
  { sid: "ct:113", type: "ct", state: "stopped", digest: "x" },
];

export const haRules = [
  { rule: "db-on-fast", type: "node-affinity", resources: "vm:104", nodes: "pve2:2,pve1", strict: 0, digest: "x" },
  { rule: "web-dns-apart", type: "resource-affinity", resources: "vm:100,ct:110", affinity: "negative", digest: "x" },
];

/** PVE 8 (no rules endpoint). */
export const haGroups = [{ group: "prefer-fast", type: "group", nodes: "pve1:2,pve2", restricted: 0, nofailback: 0, digest: "x" }];

export const cephStatus = {
  fsid: "6f1c1d2e-0000-4000-8000-000000000000",
  health: {
    status: "HEALTH_WARN",
    checks: {
      OSD_NEARFULL: { severity: "HEALTH_WARN", summary: { message: "1 nearfull osd(s)", count: 1 }, muted: false },
      PG_DEGRADED: { severity: "HEALTH_WARN", summary: { message: "Degraded data redundancy: 12/3480 objects degraded (0.345%), 3 pgs degraded", count: 3 }, muted: false },
    },
    mutes: [],
  },
  election_epoch: 42,
  quorum: [0, 1, 2],
  quorum_names: ["pve1", "pve2", "pve3"],
  monmap: { epoch: 3, min_mon_release_name: "squid", num_mons: 3 },
  osdmap: { epoch: 512, num_osds: 6, num_up_osds: 6, osd_up_since: 1763000000, num_in_osds: 6, osd_in_since: 1763000000, num_remapped_pgs: 0 },
  pgmap: {
    pgs_by_state: [
      { state_name: "active+clean", count: 126 },
      { state_name: "active+undersized+degraded", count: 3 },
    ],
    num_pgs: 129,
    num_pools: 3,
    num_objects: 3480,
    data_bytes: 480 * GiB,
    bytes_used: 1.44 * 1024 * GiB,
    bytes_avail: 3.76 * 1024 * GiB,
    bytes_total: 5.2 * 1024 * GiB,
  },
  fsmap: { epoch: 5, by_rank: [], up: 1, in: 1 },
  mgrmap: { available: true, num_standbys: 2, modules: [] },
};

export const cephPools = [
  { pool: 1, pool_name: ".mgr", size: 3, min_size: 2, pg_num: 1, pg_autoscale_mode: "on", crush_rule: 0, bytes_used: 1.5 * MiB, percent_used: 0.000001, type: "replicated" },
  { pool: 2, pool_name: "ceph-vm", size: 3, min_size: 2, pg_num: 128, pg_autoscale_mode: "on", crush_rule: 0, bytes_used: 1.3 * 1024 * GiB, percent_used: 0.27, type: "replicated" },
  { pool: 3, pool_name: "cephfs_data", size: 3, min_size: 2, pg_num: 32, pg_autoscale_mode: "on", crush_rule: 0, bytes_used: 210 * GiB, percent_used: 0.043, type: "replicated" },
];

/** GET nodes/<n>/(qemu|lxc)/<vmid>/migrate, per guest. */
export const prechecks = {
  "qemu/100": {
    running: 1,
    "has-dbus-vmstate": 1,
    allowed_nodes: ["pve2"],
    not_allowed_nodes: { pve3: { unavailable_storages: ["local-lvm"] } },
    local_resources: [],
    "mapped-resources": [],
    "mapped-resource-info": {},
    local_disks: [
      { volid: "local-lvm:vm-100-cloudinit", drivename: "ide2", cdrom: 1, is_cloudinit: 1, is_unused: 0, is_vmstate: 0, is_tpmstate: 0, shared: 0, replicate: 1, is_attached: 1 },
      { volid: "local-lvm:vm-100-disk-0", drivename: "scsi0", size: 32 * GiB, cdrom: 0, is_cloudinit: 0, is_unused: 0, is_vmstate: 0, is_tpmstate: 0, shared: 0, replicate: 1, is_attached: 1 },
    ],
    "dependent-ha-resources": [],
  },
  "qemu/101": {
    running: 1,
    allowed_nodes: ["pve2", "pve3"],
    not_allowed_nodes: {},
    local_resources: ["hostpci0"],
    "mapped-resources": [],
    "mapped-resource-info": {},
    local_disks: [{ volid: "local:iso/win11.iso", drivename: "ide0", cdrom: 1, is_cloudinit: 0, shared: 0 }],
  },
  "qemu/104": { running: 1, allowed_nodes: ["pve1", "pve3"], not_allowed_nodes: {}, local_resources: [], "mapped-resource-info": {}, local_disks: [] },
  "qemu/105": { running: 0, allowed_nodes: ["pve1", "pve2"], not_allowed_nodes: {}, local_resources: [], "mapped-resource-info": {}, local_disks: [] },
  "lxc/110": { running: 1, "allowed-nodes": ["pve2", "pve3"], "not-allowed-nodes": {} },
  "lxc/111": { running: 1, "allowed-nodes": ["pve1", "pve3"], "not-allowed-nodes": {} },
  "lxc/112": { running: 1, "allowed-nodes": ["pve1", "pve2"], "not-allowed-nodes": {} },
  "lxc/113": { running: 0, "allowed-nodes": ["pve1", "pve2"], "not-allowed-nodes": {} },
};

export const guestConfig = (type, vmid) =>
  type === "qemu"
    ? { name: guests.find((x) => x.vmid === vmid)?.name, memory: "2048", cores: 2, scsi0: `local-lvm:vm-${vmid}-disk-0,size=32G`, net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0", ostype: "l26", digest: "x" }
    : { hostname: guests.find((x) => x.vmid === vmid)?.name, memory: 512, cores: 1, rootfs: `local-lvm:subvol-${vmid}-disk-0,size=8G`, net0: "name=eth0,bridge=vmbr0,ip=dhcp", ostype: "debian", digest: "x" };

export const guestStatus = (type, vmid) => {
  const x = guests.find((y) => y.type === type && y.vmid === vmid);
  const running = x?.status === "running";
  return {
    vmid,
    name: x?.name,
    status: x?.status ?? "stopped",
    ...(type === "qemu" ? { qmpstatus: x?.status } : {}),
    cpu: x?.cpu ?? 0,
    cpus: x?.maxcpu ?? 1,
    mem: x?.mem ?? 0,
    maxmem: x?.maxmem ?? 0,
    disk: 0,
    maxdisk: x?.maxdisk ?? 0,
    uptime: running ? 500_000 : 0,
    netin: 0,
    netout: 0,
    diskread: 0,
    diskwrite: 0,
    ...(x?.hastate ? { ha: { managed: 1, state: x.hastate } } : { ha: { managed: 0 } }),
  };
};

export const sensors = { available: true, readings: [{ chip: "k10temp-pci-00c3", label: "Tctl", temp: 51.2, crit: 95 }] };
export const rebootRequired = { available: true, required: true, source: "ssh", flag: true, packages: ["proxmox-kernel-6.17"], runningKernel: "6.17.2-1-pve", newestKernel: "6.17.4-1-pve", kernelPending: true, checkedAt: Date.now() };
