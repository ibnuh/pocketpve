// A homelab-sized Proxmox for scripts/bench/server.ts: 3 nodes, 100 guests, storages, 30 days
// of RRD and tasks. Answers are the JSON text PVE would send (`{"data": ...}`), made once.
import { addSample, type HostHistory } from "../../server/src/temp-history.ts";

export const NODES = ["pve1", "pve2", "pve3"];
export const GUESTS = 100;
const GiB = 1024 ** 3;

// Deterministic pseudo-random numbers, so every run sees the same world.
function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

export interface World {
  answers: Map<string, string>;
}

export function makeWorld(): World {
  const r = rng(42);
  const now = Math.floor(Date.now() / 1000);
  const resources: Record<string, unknown>[] = [];
  for (const node of NODES)
    resources.push({ id: `node/${node}`, type: "node", node, status: "online", cpu: 0.1 + r() * 0.3, maxcpu: 16, mem: 30 * GiB, maxmem: 64 * GiB, disk: 40 * GiB, maxdisk: 94 * GiB, uptime: 3_000_000 });
  for (let i = 0; i < GUESTS; i++) {
    const type = i % 3 === 0 ? "lxc" : "qemu";
    const vmid = 100 + i;
    const node = NODES[i % NODES.length]!;
    const running = r() > 0.15;
    resources.push({
      id: `${type}/${vmid}`, type, vmid, node, name: `guest-${vmid}`, status: running ? "running" : "stopped", template: 0,
      cpu: running ? r() * 0.5 : 0, maxcpu: 4, mem: running ? Math.round(r() * 4 * GiB) : 0, maxmem: 4 * GiB,
      disk: Math.round(r() * 20 * GiB), maxdisk: 32 * GiB, uptime: running ? 100_000 : 0, netin: 1e9, netout: 1e9, diskread: 1e9, diskwrite: 1e9, tags: i % 5 ? "" : "prod",
    });
  }
  for (const node of NODES) {
    resources.push({ id: `storage/${node}/local`, type: "storage", node, storage: "local", status: "available", disk: 30 * GiB, maxdisk: 94 * GiB, content: "iso,vztmpl,backup", plugintype: "dir", shared: 0 });
    resources.push({ id: `storage/${node}/local-lvm`, type: "storage", node, storage: "local-lvm", status: "available", disk: 700 * GiB, maxdisk: 800 * GiB, content: "images,rootdir", plugintype: "lvmthin", shared: 0 });
  }
  const answers = new Map<string, string>();
  const put = (path: string, data: unknown) => answers.set(path, JSON.stringify({ data }));
  put("cluster/resources", resources);
  put("cluster/status", [{ type: "cluster", name: "lab", quorate: 1, nodes: 3 }, ...NODES.map((n, i) => ({ type: "node", name: n, id: `node/${n}`, online: 1, local: i === 0 ? 1 : 0, ip: `10.0.0.${i + 1}` }))]);
  put("version", { version: "9.1.0", release: "9.1", repoid: "x" });
  put("cluster/backup", []);
  put("storage", [
    { storage: "local", type: "dir", content: "iso,vztmpl,backup", path: "/var/lib/vz" },
    { storage: "local-lvm", type: "lvmthin", content: "images,rootdir", vgname: "pve" },
  ]);
  put("cluster/ha/status/current", []);

  // 30 days of tasks: ~20 a day.
  const tasks: Record<string, unknown>[] = [];
  for (let i = 0; i < 600; i++) {
    const start = now - i * 4320;
    const node = NODES[i % 3]!;
    const type = ["vzdump", "qmstart", "qmstop", "vzstart", "qmsnapshot"][i % 5]!;
    tasks.push({ upid: `UPID:${node}:0000${(4096 + i).toString(16)}:00ABCDEF:${start.toString(16).toUpperCase()}:${type}:${100 + (i % GUESTS)}:root@pam:`, node, type, id: String(100 + (i % GUESTS)), user: "root@pam", starttime: start, endtime: start + 30, status: i % 37 ? "OK" : "job errors" });
  }
  put("cluster/tasks", tasks);

  const rrd = (points: number, step: number, guest: boolean) =>
    Array.from({ length: points }, (_, i) => ({
      time: now - (points - i) * step,
      cpu: 0.1 + 0.05 * Math.sin(i / 10),
      maxcpu: guest ? 4 : 16,
      mem: (guest ? 2 : 30) * GiB + i * 1000,
      maxmem: (guest ? 4 : 64) * GiB,
      netin: 1000 + i, netout: 2000 + i, diskread: 3000, diskwrite: 4000,
      ...(guest ? { disk: 10 * GiB, maxdisk: 32 * GiB } : { loadavg: 1.2, iowait: 0.01, swaptotal: 8 * GiB, swapused: 0.1 * GiB, roottotal: 94 * GiB, rootused: 40 * GiB, memtotal: 64 * GiB, memused: 30 * GiB, netin: 1000, netout: 2000 }),
    }));
  for (const node of NODES) {
    put(`nodes/${node}/status`, { cpu: 0.2, wait: 0.01, loadavg: ["1.0", "1.1", "1.2"], memory: { used: 30 * GiB, total: 64 * GiB, free: 34 * GiB }, swap: { used: 0, total: 8 * GiB, free: 8 * GiB }, rootfs: { used: 40 * GiB, total: 94 * GiB, avail: 54 * GiB, free: 54 * GiB }, uptime: 3_000_000, cpuinfo: { cpus: 16, model: "AMD", sockets: 1, cores: 8 }, pveversion: "pve-manager/9.1.0/x", kversion: "Linux 6.17" });
    // timeframe=month: 30 days at ~1 h (PVE answers about 700 points).
    put(`nodes/${node}/rrddata?timeframe=month&cf=AVERAGE`, rrd(720, 3600, false));
    put(`nodes/${node}/rrddata?timeframe=hour&cf=AVERAGE`, rrd(70, 60, false));
    put(`nodes/${node}/disks/list?include-partitions=1`, []);
    put(`nodes/${node}/disks/list`, []);
    put(`nodes/${node}/apt/update`, []);
    put(`nodes/${node}/tasks`, tasks.filter((t) => t.node === node && t.type === "vzdump").slice(0, 60));
    for (const st of ["local", "local-lvm"]) {
      const used = (st === "local" ? 30 : 700) * GiB;
      put(`nodes/${node}/storage/${st}/rrddata?timeframe=month&cf=AVERAGE`, Array.from({ length: 720 }, (_, i) => ({ time: now - (720 - i) * 3600, used: used - (720 - i) * 50 * 1024 ** 2, total: (st === "local" ? 94 : 800) * GiB })));
      put(`nodes/${node}/storage/${st}/content?content=backup`, []);
    }
  }
  for (const g of resources.filter((x) => x.type === "qemu" || x.type === "lxc")) {
    const base = `nodes/${g.node as string}/${g.type as string}/${g.vmid as number}`;
    put(`${base}/rrddata?timeframe=month&cf=AVERAGE`, rrd(720, 3600, true));
    put(`${base}/config`, { name: g.name, onboot: (g.vmid as number) % 2, memory: 4096, cores: 4 });
    put(`${base}/status/current`, { ...g, ha: { managed: 0 } });
  }
  return { answers };
}

/** The JSON text for `path` (relative to /api2/json/, with its query), or undefined. */
export function answer(world: World, method: string, path: string): string | undefined {
  if (method !== "GET") return JSON.stringify({ data: null });
  return world.answers.get(path) ?? world.answers.get(path.split("?")[0]!);
}

/** A host's temperature history with `days` of one-a-minute samples (5 series). */
export function tempHistory(days: number): HostHistory {
  const h: HostHistory = { first: null, series: {}, rings: [0, 1, 2, 3].map(() => ({ rows: [], cur: null })) } as HostHistory;
  const series = [
    { key: "cpu", group: "cpu", label: "CPU", high: 80, crit: 95 },
    { key: "nvme0", group: "drive", label: "NVMe 0", high: 70, crit: 85 },
    { key: "nvme1", group: "drive", label: "NVMe 1", high: 70, crit: 85 },
    { key: "gpu", group: "other", label: "GPU" },
    { key: "board", group: "other", label: "Board" },
  ] as const;
  const end = Math.floor(Date.now() / 1000);
  for (let t = end - days * 86400; t <= end; t += 60)
    addSample(h, t, series.map((s, i) => ({ series: { ...s } as never, value: 40 + i * 3 + 5 * Math.sin(t / 3600) })));
  return h;
}
