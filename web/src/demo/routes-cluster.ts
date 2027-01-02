/** Cluster reads: status, HA, Ceph, backup jobs, the migrate precheck and guest addresses. */
import { reachableAddresses } from "../../../server/src/addresses.ts";
import { GiB, hashUnit, nodeOf } from "./extras-util.ts";
import type { DemoGuest, DemoHost } from "./model.ts";
import { HttpError } from "./router.ts";
import type { Ctx, Router } from "./router.ts";
import { guestAt } from "./routes-guest.ts";

const sid = (g: DemoGuest) => `${g.type === "qemu" ? "vm" : "ct"}:${g.vmid}`;
const haGuests = (h: DemoHost) => h.guests.filter((g) => g.hastate);
const isCluster = (h: DemoHost) => h.nodes.length > 1;

/** Backup jobs of each host: a nightly one for most guests, a weekly one for the rest. */
export function backupJobs(c: Ctx): Record<string, string | number>[] {
  const h = c.host;
  const store = h.storages.find((s) => s.content.includes("backup") && s.shared)?.storage ?? h.storages.find((s) => s.content.includes("backup"))?.storage ?? "local";
  const running = h.guests.filter((g) => !g.config.template && g.status === "running").map((g) => g.vmid);
  const nightly = running.slice(0, Math.max(1, Math.ceil(running.length * 0.7)));
  return [
    {
      id: "backup-d3m0-nightly",
      type: "vzdump",
      schedule: "02:00",
      storage: store,
      enabled: 1,
      vmid: nightly.join(","),
      mode: "snapshot",
      compress: "zstd",
      "notes-template": "{{guestname}} nightly",
      comment: "Nightly backups",
      "prune-backups": "keep-daily=7,keep-weekly=4,keep-monthly=3",
    },
    {
      id: "backup-d3m0-weekly",
      type: "vzdump",
      schedule: "sun 03:30",
      storage: store,
      enabled: h.id === "lab" ? 0 : 1,
      all: 1,
      exclude: nightly.join(","),
      mode: "stop",
      compress: "zstd",
      comment: "Weekly, everything else",
      "prune-backups": "keep-weekly=4",
    },
  ];
}

function cephStatus(h: DemoHost, now: number) {
  const st = h.storages.find((s) => s.plugintype === "rbd");
  const used = st ? st.base + st.growth * ((now - st.growthT0) / 86_400_000) : 1.4 * 1024 * GiB;
  const total = st?.total ?? 5.2 * 1024 * GiB;
  const pve3Up = h.nodes.find((n) => n.node === "pve3")?.online !== false;
  const osds = h.nodes.length * 2;
  const up = pve3Up ? osds : osds - 2;
  const warn = !pve3Up;
  return {
    fsid: "6d656d6f-6465-6d6f-2d63-657068303031",
    health: {
      status: warn ? "HEALTH_WARN" : "HEALTH_OK",
      checks: warn
        ? {
            OSD_DOWN: { severity: "HEALTH_WARN", summary: { message: "2 osds down", count: 2 }, muted: false },
            PG_DEGRADED: { severity: "HEALTH_WARN", summary: { message: "Degraded data redundancy: 41/123 objects degraded", count: 41 }, muted: false },
          }
        : {},
    },
    quorum_names: h.nodes.filter((n) => n.online).map((n) => n.node),
    monmap: { epoch: 3, num_mons: h.nodes.length },
    osdmap: { epoch: 211, num_osds: osds, num_up_osds: up, num_in_osds: osds, num_remapped_pgs: 0 },
    pgmap: {
      pgs_by_state: warn ? [{ state_name: "active+clean", count: 97 }, { state_name: "active+undersized+degraded", count: 32 }] : [{ state_name: "active+clean", count: 129 }],
      num_pgs: 129,
      num_pools: 3,
      bytes_used: Math.round(used * 3),
      bytes_avail: Math.round((total - used) * 3),
      bytes_total: Math.round(total * 3),
      read_bytes_sec: Math.round(4e6 + hashUnit(Math.floor(now / 5000)) * 2e7),
      write_bytes_sec: Math.round(2e6 + hashUnit(Math.floor(now / 5000), 1) * 8e6),
    },
    mgrmap: { available: true, num_standbys: h.nodes.length - 1 },
  };
}

function interfacesQemu(g: DemoGuest) {
  const mac = /virtio=([0-9A-F:]+)/i.exec(String(g.config.net0 ?? ""))?.[1]?.toLowerCase() ?? "bc:24:11:00:00:01";
  const ip = `10.20.0.${100 + (g.vmid % 100)}`;
  const v6 = `fd00:20::${(g.vmid % 0xffff).toString(16)}`;
  const isWin = String(g.config.ostype ?? "").startsWith("win");
  return {
    result: [
      { name: isWin ? "Loopback Pseudo-Interface 1" : "lo", "hardware-address": "00:00:00:00:00:00", "ip-addresses": [{ "ip-address": "127.0.0.1", "ip-address-type": "ipv4", prefix: 8 }, { "ip-address": "::1", "ip-address-type": "ipv6", prefix: 128 }], statistics: {} },
      {
        name: isWin ? "Ethernet" : "ens18",
        "hardware-address": mac,
        "ip-addresses": [
          { "ip-address": ip, "ip-address-type": "ipv4", prefix: 24 },
          { "ip-address": v6, "ip-address-type": "ipv6", prefix: 64 },
          { "ip-address": `fe80::be24:11ff:fe${(g.vmid % 256).toString(16).padStart(2, "0")}:10`, "ip-address-type": "ipv6", prefix: 64 },
        ],
        statistics: { "rx-bytes": 9_876_543_210, "tx-bytes": 1_234_567_890 },
      },
      ...(g.vmid === 103 ? [{ name: "docker0", "hardware-address": "02:42:5e:1c:00:01", "ip-addresses": [{ "ip-address": "172.17.0.1", "ip-address-type": "ipv4", prefix: 16 }] }] : []),
    ],
  };
}

function interfacesLxc(g: DemoGuest) {
  const net = String(g.config.net0 ?? "");
  const mac = /hwaddr=([0-9A-F:]+)/i.exec(net)?.[1] ?? "BC:24:11:00:00:01";
  const ipm = /ip=([0-9./]+)/.exec(net)?.[1];
  const ip = ipm && ipm.includes(".") ? ipm : `10.20.0.${150 + (g.vmid % 90)}/24`;
  return [
    { name: "lo", hwaddr: "00:00:00:00:00:00", inet: "127.0.0.1/8", inet6: "::1/128" },
    { name: "eth0", hwaddr: mac.toLowerCase(), inet: ip, inet6: `fe80::be24:11ff:fe${(g.vmid % 256).toString(16).padStart(2, "0")}:10/64` },
  ];
}

/** What the agent's `get-fsinfo` answers: invented, sized after the VM's disk. */
function filesystemsQemu(g: DemoGuest) {
  const size = Number(/size=(\d+)G/.exec(String(g.config.scsi0 ?? ""))?.[1] ?? 32) * GiB;
  const fs = (name: string, mountpoint: string, type: string, total: number, full: number) => ({
    name,
    mountpoint,
    type,
    "total-bytes": Math.round(total),
    "total-bytes-privileged": Math.round(total * 1.05),
    "used-bytes": Math.round(total * full),
    disk: [],
  });
  if (String(g.config.ostype ?? "").startsWith("win")) {
    return { result: [fs("\\\\?\\Volume{0a1b2c3d-0000-0000-0000-100000000000}\\", "C:\\", "NTFS", size * 0.99, 0.71), fs("\\\\?\\Volume{0a1b2c3d-0000-0000-0000-200000000000}\\", "System Reserved", "NTFS", 0.5 * GiB, 0.8)] };
  }
  const root = fs("sda2", "/", "ext4", size * 0.4, 0.46);
  const boot = fs("sda1", "/boot/efi", "vfat", 0.5 * GiB, 0.12);
  if (g.vmid !== 103) return { result: [root, boot, fs("loop0", "/snap/core22/1122", "squashfs", 0.07 * GiB, 1)] };
  // The build machine: enough of them to fold away, one nearly full.
  return {
    result: [
      root,
      boot,
      fs("sdb1", "/var/lib/docker", "ext4", size * 0.3, 0.94),
      fs("sdc1", "/srv/build-cache", "xfs", size * 0.2, 0.78),
      fs("sdd1", "/home", "btrfs", size * 0.5, 0.33),
      fs("sdd1", "/home/.snapshots", "btrfs", size * 0.5, 0.33),
      fs("sde1", "/mnt/artifacts/nightly/release-candidates", "ext4", size * 0.15, 0.21),
      fs("tmpfs", "/run", "tmpfs", 2 * GiB, 0.01),
      fs("overlay", "/var/lib/docker/overlay2/4f2a/merged", "overlay", size * 0.3, 0.94),
    ],
  };
}

/** What `GET /api/guests/find?addresses=1` lists for a running guest, if it answers. */
export function demoAddresses(g: DemoGuest): string[] {
  const silent = g.type === "qemu" && (!g.config.agent || String(g.config.agent).startsWith("0") || String(g.config.ostype) === "other");
  return silent ? [] : reachableAddresses(g.type === "qemu" ? interfacesQemu(g) : interfacesLxc(g));
}

function migratePrecheck(c: Ctx, g: DemoGuest) {
  const others = c.host.nodes.filter((n) => n.node !== g.node);
  const disks = Object.entries(g.config)
    .filter(([k, v]) => /^(scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp)\d*$/.test(k) && typeof v === "string" && !v.startsWith("none"))
    .map(([k, v]) => ({ drive: k, volid: String(v).split(",")[0]!, size: /size=(\d+)([GMT])/.exec(String(v)) }))
    .filter((d) => d.volid.startsWith("local"));
  const allowed: string[] = [];
  const notAllowed: Record<string, unknown> = {};
  for (const n of others) {
    if (!n.online) notAllowed[n.node] = { unavailable_storages: [] };
    else allowed.push(n.node);
  }
  const unit = (m: RegExpExecArray | null) => (m ? Number(m[1]) * (m[2] === "T" ? 1024 ** 4 : m[2] === "G" ? GiB : 1024 ** 2) : undefined);
  if (g.type === "lxc") {
    return {
      running: g.status === "running" ? 1 : 0,
      "allowed-nodes": allowed,
      "not-allowed-nodes": Object.fromEntries(Object.entries(notAllowed).map(([k]) => [k, { "unavailable-storages": [] }])),
      "dependent-ha-resources": [],
    };
  }
  return {
    running: g.status === "running" ? 1 : 0,
    allowed_nodes: allowed,
    not_allowed_nodes: notAllowed,
    local_disks: disks.map((d) => ({ volid: d.volid, drivename: d.drive, size: unit(d.size), cdrom: 0, is_unused: 0 })),
    local_resources: [],
    "mapped-resources": [],
    "mapped-resource-info": {},
    "dependent-ha-resources": [],
  };
}

export function registerCluster(r: Router): void {
  r.get("pve/cluster/status", (c) => {
    const h = c.host;
    const nodes = h.nodes.map((n, i) => ({ type: "node", id: `node/${n.node}`, name: n.node, nodeid: i + 1, ip: n.ip, local: i === 0 ? 1 : 0, online: n.online ? 1 : 0, level: "" }));
    if (!isCluster(h)) return nodes;
    const online = h.nodes.filter((n) => n.online).length;
    return [{ type: "cluster", id: "cluster", name: h.cluster ?? h.name, nodes: h.nodes.length, quorate: online * 2 > h.nodes.length ? 1 : 0, version: 7 }, ...nodes];
  });

  r.get("pve/cluster/ha/status/current", (c) => {
    const h = c.host;
    if (!isCluster(h)) return [{ id: "quorum", type: "quorum", node: h.nodes[0]!.node, quorate: 1, status: "OK" }];
    const t = Math.floor(c.now / 1000);
    return [
      { id: "quorum", type: "quorum", node: h.nodes[0]!.node, quorate: 1, status: "OK" },
      { id: "master", type: "master", node: h.nodes[0]!.node, status: `${h.nodes[0]!.node} (active, ${new Date((t - 3) * 1000).toDateString()})`, timestamp: t - 3 },
      ...h.nodes.map((n) => ({ id: `lrm:${n.node}`, type: "lrm", node: n.node, status: `${n.node} (${n.online ? (haGuests(h).some((g) => g.node === n.node) ? "active" : "idle") : "old timestamp - dead?"}, ${new Date((t - 5) * 1000).toDateString()})` })),
      ...haGuests(h).map((g) => ({
        id: `service:${sid(g)}`,
        type: "service",
        sid: sid(g),
        node: g.node,
        state: g.hastate === "started" ? (g.status === "running" ? "started" : "starting") : g.hastate,
        request_state: g.hastate,
        crm_state: g.hastate === "started" && g.status === "running" ? "started" : g.hastate,
        status: `${sid(g)} (${g.node}, ${g.hastate})`,
      })),
      { id: "fencing", type: "fencing", "armed-state": "armed", status: "armed" },
    ];
  });
  r.get("pve/cluster/ha/resources", (c) =>
    haGuests(c.host).map((g) => ({ sid: sid(g), type: g.type === "qemu" ? "vm" : "ct", state: g.hastate, max_restart: 1, max_relocate: 1, digest: "0", ...(g.vmid === 200 ? { comment: "Public web front end" } : {}) })),
  );
  r.get("pve/cluster/ha/rules", (c) => {
    const ha = haGuests(c.host);
    if (!isCluster(c.host) || ha.length === 0) return [];
    const ids = ha.map(sid);
    return [
      { rule: "prefer-fast-nodes", type: "node-affinity", resources: ids.filter((s) => s !== "ct:213").join(","), nodes: "pve1:2,pve2:2,pve3:1", strict: 0, comment: "Keep services off the small node when possible", digest: "0" },
      { rule: "web-and-db-apart", type: "resource-affinity", resources: ids.filter((s) => s === "vm:200" || s === "vm:202").join(","), affinity: "negative", comment: "Never on the same node", digest: "0" },
    ];
  });
  r.get("pve/cluster/ceph/status", (c) => {
    if (!c.host.storages.some((s) => s.plugintype === "rbd" || s.plugintype === "cephfs")) throw new HttpError(500, "binary not installed: /usr/bin/ceph-mon");
    return cephStatus(c.host, c.now);
  });
  r.get("pve/nodes/:node/ceph/pool", (c) => {
    nodeOf(c);
    const st = c.host.storages.find((s) => s.plugintype === "rbd");
    if (!st) throw new HttpError(500, "binary not installed: /usr/bin/ceph-mon");
    const used = st.base + st.growth * ((c.now - st.growthT0) / 86_400_000);
    return [
      { pool: 1, pool_name: ".mgr", size: 3, min_size: 2, pg_num: 1, bytes_used: 3 * 1024 ** 2, percent_used: 0.000001, type: "replicated", crush_rule_name: "replicated_rule" },
      { pool: 2, pool_name: "ceph-vm", size: 3, min_size: 2, pg_num: 64, bytes_used: Math.round(used * 3), percent_used: used / st.total, type: "replicated", crush_rule_name: "replicated_rule" },
      { pool: 3, pool_name: "cephfs_data", size: 3, min_size: 2, pg_num: 32, bytes_used: 630 * GiB, percent_used: 0.04, type: "replicated", crush_rule_name: "replicated_rule" },
      { pool: 4, pool_name: "cephfs_metadata", size: 3, min_size: 2, pg_num: 32, bytes_used: 1.2 * GiB, percent_used: 0.0001, type: "replicated", crush_rule_name: "replicated_rule" },
    ];
  });



  r.get("pve/nodes/:node/:type/:vmid/migrate", (c) => {
    if (c.p.type !== "qemu" && c.p.type !== "lxc") throw new HttpError(501, "not implemented");
    return migratePrecheck(c, guestAt(c));
  });

  /** The VM, if its agent answers; else the error PVE gives. */
  const agentOf = (c: Ctx): DemoGuest => {
    c.p.type = "qemu";
    const g = guestAt(c);
    if (g.status !== "running") throw new HttpError(500, `VM ${g.vmid} is not running`);
    if (!g.config.agent || String(g.config.agent).startsWith("0")) throw new HttpError(500, "No QEMU guest agent configured");
    if (String(g.config.ostype) === "other") throw new HttpError(500, "QEMU guest agent is not running");
    return g;
  };
  r.get("pve/nodes/:node/qemu/:vmid/agent/network-get-interfaces", (c) => interfacesQemu(agentOf(c)));
  r.get("pve/nodes/:node/qemu/:vmid/agent/get-fsinfo", (c) => filesystemsQemu(agentOf(c)));
  r.get("pve/nodes/:node/lxc/:vmid/interfaces", (c) => {
    c.p.type = "lxc";
    const g = guestAt(c);
    if (g.status !== "running") throw new HttpError(500, `CT ${g.vmid} not running`);
    return interfacesLxc(g);
  });
}
