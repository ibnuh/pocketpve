// Mock PVE data for the rendered-performance harness (web/scripts/perf.mjs).
// Built on web/scripts/fixtures.mjs (the screenshots' mock data); adds the pieces the
// perf scenarios need that shots.mjs never exercises live: jittering polls (so every
// answer has a new identity and new numbers, like a real host), a full rrddata table for
// the node Metrics tab, a stateful firewall-log tail that can burst, 200+ tasks for the
// list, a multi-host `me` + /api/overview payload for "Home (all hosts)", and guest
// detail endpoints for route transitions. All invented data; nothing from a real host.
import * as fx from "../fixtures.mjs";

export { fx };
export const NODE = fx.NODE;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

let tick = 0;
/** Bump once per poll answer, so numbers (and object identities) change like a real host. */
export function nextTick() {
  return ++tick;
}

/** cluster/resources with per-poll jitter: every guest's cpu/mem move a little. */
export function resourcesJittered(guests = fx.guests, t = nextTick()) {
  const wave = (i) => 0.5 + 0.5 * Math.sin(t / 7 + i / 3);
  const moved = guests.map((g, i) => {
    if (g.status !== "running" && !g.cpu) return g;
    const memRatio = g.maxmem ? (g.mem ?? 0) / g.maxmem : 0;
    return {
      ...g,
      cpu: Math.min(0.99, Math.max(0.001, (g.cpu ?? 0.01) * (0.85 + 0.3 * wave(i)))),
      mem: g.maxmem ? Math.round(g.maxmem * Math.min(0.99, Math.max(0.05, memRatio * (0.9 + 0.2 * wave(i + 5))))) : g.mem,
      netin: g.netin ? g.netin + 1000 * t : g.netin,
      netout: g.netout ? g.netout + 1000 * t : g.netout,
    };
  });
  const node = { ...fx.nodeResource, cpu: 0.1 + 0.05 * Math.sin(t / 4), uptime: fx.nodeResource.uptime + t * 5 };
  const storages = fx.storages.map((s) => ({ ...s, disk: s.disk + t * MiB }));
  const sdn = { id: "sdn/proxmox/localnetwork", type: "sdn", node: NODE, sdn: "localnetwork", status: "ok" };
  return [node, ...moved, ...storages, sdn];
}

/** nodes/<n>/status with a per-poll uptime/cpu/loadavg jitter. */
export function nodeStatusJittered(t = nextTick()) {
  const base = fx.nodeStatus;
  return {
    ...base,
    cpu: 0.11 + 0.05 * Math.sin(t / 3),
    loadavg: base.loadavg.map((l, i) => (Number(l) + 0.2 * Math.sin(t / 5 + i)).toFixed(2)),
    uptime: base.uptime + t * 5,
    memory: { ...base.memory, used: base.memory.used + t * MiB },
  };
}

/** rrddata with every column MetricsTab knows about (hour timeframe, 70 points/minute). */
export function rrdFull(t0OffsetMinutes = 70, n = 70) {
  const t0 = Math.floor(Date.now() / 1000) - t0OffsetMinutes * 60;
  return Array.from({ length: n }, (_, i) => {
    const w = (j) => Math.sin(i / 5 + j) + Math.sin(i / 11 + 2 * j);
    return {
      time: t0 + i * 60,
      cpu: 0.1 + 0.06 * w(0) + (i > n - 8 ? 0.3 : 0),
      iowait: 0.004 + 0.003 * Math.sin(i / 3),
      loadavg: 1.6 + 0.5 * w(1) + (i > n - 6 ? 1.4 : 0),
      memused: (43 + 1.5 * w(2)) * GiB,
      memtotal: 62.7 * GiB,
      memavailable: (19 - 1.5 * w(2)) * GiB,
      swapused: 312 * MiB,
      swaptotal: 8 * GiB,
      netin: 2 * MiB * (1 + w(3)) + i * 10_000,
      netout: MiB * (1 + w(4)) + i * 5000,
      rootused: 41.2 * GiB + i * 8 * MiB,
      roottotal: 93.9 * GiB,
      pressurecpusome: 0.4 + 0.3 * Math.abs(w(5)),
      pressureiosome: 0.2 + 0.3 * Math.abs(w(6)),
      pressureiofull: 0.02 + 0.02 * Math.abs(w(7)),
      pressurememorysome: 0.1 + 0.1 * Math.abs(w(8)),
      pressurememoryfull: 0,
    };
  });
}

/** One rrddata answer with the last point moved and one new point appended (a real poll). */
export function rrdAdvance(points, t = nextTick()) {
  const last = points[points.length - 1];
  const next = { ...last, time: last.time + 60, cpu: 0.1 + 0.05 * Math.sin(t / 3) };
  return [...points.slice(1), next];
}

// --- firewall log -----------------------------------------------------------------------------

const CHAINS = ["tap101i0-IN", "veth112i0-OUT", "PVEFW-HOST-IN", "PVEFW-FORWARD", "fwbr101i0-IN"];
const ACTS = ["DROP", "ACCEPT", "ACCEPT", "REJECT"];
const PROTO = ["TCP", "UDP", "TCP", "ICMP"];
const pad = (n) => String(n).padStart(2, "0");

/** One PVE firewall-log row: `VMID LOGID CHAIN DATE +0100 POLICY: PACKET_FIELDS`. */
function fwRow(n, at = Date.now()) {
  const vmid = [0, 101, 112, 113][n % 4];
  const chain = CHAINS[n % CHAINS.length];
  const d = new Date(at);
  const date = `${pad(d.getDate())}/${d.toLocaleString("en", { month: "short" })}/${d.getFullYear()}:${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const action = ACTS[n % ACTS.length];
  const proto = PROTO[n % PROTO.length];
  const id = n % 65000;
  let packet;
  if (proto === "ICMP") {
    packet = `IN=vmbr0 OUT= SRC=192.0.2.${(n % 250) + 1} DST=10.20.0.${(n % 20) + 1} LEN=84 TOS=0x00 PREC=0x00 TTL=57 ID=${id} PROTO=ICMP TYPE=8 CODE=0`;
  } else {
    const spt = proto === "TCP" ? 1024 + (n % 60000) : 53000 + (n % 2000);
    packet = `IN=vmbr0 OUT= MAC=02:00:00:00:00:00 SRC=192.0.2.${(n % 250) + 1} DST=10.20.0.${(n % 20) + 1} LEN=60 TOS=0x00 TTL=57 ID=${id} PROTO=${proto} SPT=${spt} DPT=${n % 900}${proto === "TCP" ? " WINDOW=29200 RES=0x00 SYN URGP=0" : " LEN=76"}`;
  }
  const t =
    n % 200 === 0
      ? `${vmid} ${n % 8} - ${date} +0100 starting pvefw logger`
      : `${vmid} 6 ${chain} ${date} +0100 ${n % 30 === 0 ? "policy " : ""}${action}: ${packet}`;
  return { n, t };
}

/** Stateful tail of a firewall log, the way PVE serves it: rows with n > start, newest last. */
export function makeFwLog(initial = 600) {
  let rows = Array.from({ length: initial }, (_, i) => fwRow(i + 1, Date.now() - (initial - i) * 2000));
  return {
    /** Rows for one GET: rows with n > start, capped at limit. */
    page(start, limit) {
      return rows.filter((r) => r.n > start).slice(0, Math.max(0, limit));
    },
    /** Simulate traffic: push `k` new lines with fresh timestamps. */
    burst(k) {
      const at = Date.now();
      const nextN = rows.length + 1;
      rows = [...rows, ...Array.from({ length: k }, (_, i) => fwRow(nextN + i, at + i * 30))];
    },
    get length() {
      return rows.length;
    },
  };
}

// --- tasks ------------------------------------------------------------------------------------

const hex = (n) => n.toString(16).toUpperCase();
/** `count` task-history rows (one node, /tasks paging). */
export function tasksMany(count = 220, node = NODE) {
  const nowS = Math.floor(Date.now() / 1000);
  const types = ["vzdump", "vzstart", "vzshutdown", "qmstart", "qmreboot", "vzsnapshot", "aptupdate", "vncproxy", "hamigrate"];
  const statuses = [
    "OK",
    "OK",
    "OK",
    "OK",
    "start failed: QEMU exited with code 1",
    "OK",
    "job errors",
    "OK",
    "command 'vzdump' failed: exit code 2",
    "OK",
  ];
  return Array.from({ length: count }, (_, i) => {
    const ago = 60 + i * 2700;
    const type = types[i % types.length];
    const id = String(100 + (i % 20));
    return {
      upid: `UPID:${node}:0000${hex(4096 + i)}:00ABCDEF:${hex(nowS - ago)}:${type}:${id}:root@pam!pocketpve:`,
      node,
      type,
      id,
      user: i % 7 === 0 ? "root@pam" : "root@pam!pocketpve",
      starttime: nowS - ago,
      endtime: nowS - ago + 10 + (i % 900),
      status: statuses[i % statuses.length],
    };
  });
}

/** Sort newest first, the way the client expects cluster/tasks. */
export const sortTasks = (list) => [...list].sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0));

// --- system journal --------------------------------------------------------------------------

/** `nodes/{node}/journal` lines in the format the viewer parses (date, time, host, unit). */
export function journalMany(count = 200) {
  const start = Date.now() - count * 1000;
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(start + i * 1000);
    const date = `${d.toLocaleString("en", { month: "short" })} ${String(d.getDate()).padStart(2, " ")}`;
    const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
    const unit = ["pveproxy", "pvedaemon", "systemd", "sshd", "pvestatd"][i % 5];
    const message = i % 7 === 0 ? `worker ${i} failed to open /run/pve/queue: permission denied` : `worker ${i} finished in ${i % 300} ms`;
    return `${date} ${time} ${NODE} ${unit}[${100 + (i % 9)}]: ${message}`;
  });
}

// --- several hosts (Home "All hosts") -----------------------------------------------------------

export const meMulti = {
  ...fx.me,
  hosts: [
    { id: "main", name: "pve-main", pve: { url: "https://10.20.0.2:8006", tokenId: "root@pam!pocketpve" }, node: NODE, protectedVmids: [103], features: { sensors: true } },
    { id: "backup", name: "pve-backup", pve: { url: "https://192.0.2.10:8006", tokenId: "root@pam!pocketpve" }, node: "pve-backup", protectedVmids: [], features: { sensors: true } },
    { id: "lab", name: "pve-lab", pve: { url: "https://192.0.2.11:8006", tokenId: "root@pam!pocketpve" }, node: "pve-lab", protectedVmids: [], features: { sensors: false } },
  ],
};

function hostSummary(id, name, node, t) {
  return {
    id,
    name,
    ok: true,
    node,
    cpu: 0.12 + 0.03 * Math.sin(t / 3),
    mem: { used: (44 + t * 0.05) * GiB, total: 62.7 * GiB },
    rootfs: { used: 41.2 * GiB, total: 93.9 * GiB },
    uptime: 3_912_345 + t * 5,
    guests: { running: 17, total: 19 },
    nodes: { online: 1, total: 1 },
    guestList: fx.guests.slice(0, 6).map((g) => ({ type: g.type, vmid: g.vmid, name: g.name, status: g.status, cpu: g.cpu, mem: g.mem, maxmem: g.maxmem })),
    alerts: {
      open: t % 3,
      critical: 0,
      items: t % 3 ? [{ id: `${id}-a1`, rule: "temp", severity: "warning", title: "nvme Composite is warm", url: "/node", firstSeen: Date.now() - 3600_000 }] : [],
    },
    rebootRequired: id === "lab",
    storages: [{ storage: id === "main" ? "local-lvm" : "tank", node, used: 0.7 * 1024 * GiB, total: 2 * 1024 * GiB }],
    stoppedOnboot: id === "lab" ? [{ type: "lxc", vmid: 121, name: "minecraft" }] : [],
    soonestFull: { storage: "local-lvm", node, daysTo100: 9, full100At: Date.now() + 9 * 86400_000, bytesPerDay: 512 * MiB },
  };
}

/** /api/overview payload: three hosts, one with open alerts, jittered per poll. */
export function overviewMulti(t = nextTick()) {
  return {
    generatedAt: Date.now(),
    hosts: [hostSummary("main", "pve-main", NODE, t), hostSummary("backup", "pve-backup", "pve-backup", t + 2), hostSummary("lab", "pve-lab", "pve-lab", t + 4)],
  };
}

const quietHosts = overviewMulti(1).hosts;

/** Quiet hosts: what the cards draw stays put while what they do not draw moves every poll,
 *  as on a real idle host (guest usage, uptime seconds, forecast timestamps, generatedAt). A
 *  card should then re-render nothing. */
export function overviewSteady(t = nextTick()) {
  const hosts = structuredClone(quietHosts);
  const wave = (i) => 0.5 + 0.5 * Math.sin(t / 5 + i);
  for (const h of hosts) {
    for (const [i, g] of h.guestList.entries()) {
      g.cpu = Math.min(0.99, Math.max(0.001, (g.cpu ?? 0.01) * (0.8 + 0.4 * wave(i))));
      if (g.maxmem) g.mem = Math.round(g.maxmem * (0.4 + 0.2 * wave(i + 3)));
    }
    h.uptime += 5 * t;
    h.soonestFull.full100At = Date.now() + 9 * 86400_000;
    h.soonestFull.bytesPerDay += t;
  }
  return { generatedAt: Date.now(), hosts };
}

// --- guest detail (route transition scenario) ----------------------------------------------------

/** Everything GuestDetail's summary tab asks for, with poll jitter on usage. */
export function guestDetailMocks(vmid, type, t = nextTick()) {
  const status = {
    status: "running",
    vmid,
    cpu: 0.41 + 0.05 * Math.sin(t / 3),
    mem: 8 * GiB,
    maxmem: 16 * GiB,
    uptime: 86_400 * 3 + t * 5,
    netin: 123_456_789,
    netout: 23_456_789,
    diskread: 9_876_543_210,
    diskwrite: 1_234_567_890,
  };
  const config = {
    name: "devbox",
    cores: 8,
    memory: 16 * 1024,
    onboot: 1,
    tags: "10.20.0.146;dev",
    description: "build machine",
    ostype: type === "qemu" ? "l26" : "ubuntu",
    boot: "order=scsi0",
    ...(type === "qemu" ? { agent: "enabled=1" } : {}),
  };
  const snapshots = [{ name: "pre-upgrade", snaptime: Date.now() - 3 * 86400_000, description: "", vmstate: 0 }];
  return { "status/current": status, config, pending: [], snapshot: snapshots, rrd: rrdFull(70, 70).map((p) => ({ ...p, maxcpu: 8 })) };
}
