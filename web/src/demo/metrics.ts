/** Usage numbers and RRD history for the demo, as pure functions of the guest, its status
 *  history and the clock: nothing is stored, and every poll sees the curves move on. */
import type { StorageForecast } from "../lib/forecast.ts";
import { GiB, MiB } from "./extras-util.ts";
import type { DemoGuest, DemoHost, DemoNode, DemoStorage } from "./model.ts";

const DAY_S = 86_400;

/** Smooth noise in about [-1, 1]. */
export function wave(seed: number, x: number): number {
  return 0.5 * Math.sin(x * 1.3 + seed) + 0.3 * Math.sin(x * 0.37 + seed * 2.1) + 0.2 * Math.sin(x * 2.9 + seed * 0.7);
}

/** 0..1 over the day, highest in the evening (people stream films, run backups at night). */
function daily(tS: number, seed: number): number {
  const local = (tS / DAY_S + 0.58 + (seed % 5) * 0.01) % 1;
  return 0.5 + 0.5 * Math.sin(2 * Math.PI * (local - 0.25));
}

/** Seconds per row and rows per answer, about what Proxmox VE 9 sends. */
export const TIMEFRAMES: Record<string, { step: number; rows: number }> = {
  hour: { step: 60, rows: 70 },
  day: { step: 60, rows: 1440 },
  week: { step: 1800, rows: 336 },
  month: { step: 1800, rows: 1440 },
  year: { step: 21_600, rows: 1460 },
};

/** The sample times of a timeframe, aligned to its step, oldest first. */
export function sampleTimes(timeframe: string, nowMs: number): { times: number[]; step: number } {
  const { step, rows } = TIMEFRAMES[timeframe] ?? TIMEFRAMES.hour!;
  const last = Math.floor(nowMs / 1000 / step) * step;
  return { times: Array.from({ length: rows }, (_, i) => last - (rows - 1 - i) * step), step };
}

/** What a `cf=MAX` row has over the average one: bursts inside the row's step. A minute holds
 *  one sample, so there the two are the same. */
function peaked(row: RrdPoint, step: number, seed: number, caps: Record<string, number>, scale = 1): RrdPoint {
  if (step <= 60) return row;
  const burst = scale * Math.abs(wave(seed, row.time / step / 3)) ** 3;
  const out: RrdPoint = { ...row };
  for (const [key, weight] of Object.entries(PEAKS)) {
    const v = out[key];
    if (v !== undefined) out[key] = Math.min(caps[key] ?? Infinity, v * (1 + weight * burst));
  }
  return out;
}

/** How far a burst lifts each column; totals and limits stay as they are. */
const PEAKS: Record<string, number> = {
  cpu: 6,
  iowait: 8,
  loadavg: 3,
  mem: 0.1,
  memused: 0.1,
  netin: 12,
  netout: 9,
  diskread: 10,
  diskwrite: 7,
  pressurecpusome: 5,
  pressurecpufull: 5,
  pressureiosome: 4,
  pressureiofull: 4,
};

export const configMemBytes = (g: DemoGuest) => Number(g.config.memory ?? 512) * MiB;
export const configCores = (g: DemoGuest) => Number(g.config.cores ?? 1) * Number(g.config.sockets ?? 1);

/** Size of the guest's disks from `size=` in its config. */
export function configDiskBytes(g: DemoGuest): number {
  let total = 0;
  for (const [k, v] of Object.entries(g.config)) {
    if (!/^(scsi|virtio|sata|ide|rootfs|mp)\d*$/.test(k) || typeof v !== "string" || v.includes("media=cdrom")) continue;
    const m = /size=(\d+(?:\.\d+)?)([KMGT]?)/.exec(v);
    if (!m) continue;
    const unit = { "": 1, K: 1024, M: MiB, G: GiB, T: 1024 * GiB }[m[2] as "" | "K" | "M" | "G" | "T"];
    total += Number(m[1]) * unit;
  }
  return total;
}

/** Was the guest running at `tS`? Only the last change is known: before it, the other state. */
const runningAt = (g: DemoGuest, tS: number) => (tS * 1000 >= g.since ? g.status === "running" : g.status !== "running");

export interface GuestSample {
  cpu: number;
  mem: number;
  disk: number;
  /** Bytes per second. */
  netin: number;
  netout: number;
  diskread: number;
  diskwrite: number;
}

/** Usage of a running guest at `tS` (epoch seconds); `scale` smooths for long steps. */
export function guestSample(g: DemoGuest, tS: number, scale = 600): GuestSample {
  const seed = g.vmid * 0.731;
  const x = tS / scale;
  const busy = daily(tS, g.vmid);
  const cpu = Math.min(0.99, Math.max(0.001, g.load.cpu * (0.75 + 0.35 * wave(seed, x) + 0.4 * busy * (g.load.cpu > 0.1 ? 1 : 0.3))));
  const maxmem = configMemBytes(g);
  const mem = Math.round(maxmem * Math.min(0.98, Math.max(0.05, g.load.mem * (0.96 + 0.04 * wave(seed + 3, x / 4)))));
  const maxdisk = configDiskBytes(g);
  const disk = g.type === "lxc" ? Math.round(maxdisk * Math.min(0.97, g.load.disk + 0.01 * wave(seed + 5, x / 50))) : 0;
  const net = g.load.net * (0.6 + 0.4 * wave(seed + 1, x * 2)) * (0.4 + busy);
  return {
    cpu,
    mem,
    disk,
    netin: Math.max(0, net * 900_000 * (1 + g.load.cpu * 8)),
    netout: Math.max(0, net * 260_000 * (1 + g.load.cpu * 20)),
    diskread: Math.max(0, (0.5 + 0.5 * wave(seed + 7, x * 3)) * 400_000 * (1 + g.load.cpu * 5)),
    diskwrite: Math.max(0, (0.5 + 0.5 * wave(seed + 9, x * 3)) * 250_000 * (1 + g.load.cpu * 3)),
  };
}

/** The numbers `cluster/resources` and `status/current` show now. */
export function guestNow(g: DemoGuest, nowMs: number) {
  const running = g.status === "running" || g.status === "paused";
  const s = guestSample(g, nowMs / 1000, 90);
  const upS = running ? Math.max(1, Math.floor((nowMs - g.since) / 1000)) : 0;
  // Counters grow with uptime at the guest's average rate.
  const avg = guestSample(g, nowMs / 1000, 86_400);
  return {
    running,
    cpu: g.status === "running" ? s.cpu : 0,
    mem: running ? s.mem : 0,
    maxmem: configMemBytes(g),
    maxcpu: configCores(g),
    disk: g.type === "lxc" ? s.disk : 0,
    maxdisk: configDiskBytes(g),
    uptime: upS,
    netin: Math.round(avg.netin * upS),
    netout: Math.round(avg.netout * upS),
    diskread: Math.round(avg.diskread * upS),
    diskwrite: Math.round(avg.diskwrite * upS),
    pressure: running ? { cpu: 30 * s.cpu, io: 0.5 + 2 * Math.abs(wave(g.vmid, nowMs / 60_000)), mem: 0 } : { cpu: 0, io: 0, mem: 0 },
  };
}

export type RrdPoint = { time: number } & Record<string, number | undefined>;

export function guestRrd(g: DemoGuest, timeframe: string, nowMs: number, cf = "AVERAGE"): RrdPoint[] {
  const { times, step } = sampleTimes(timeframe, nowMs);
  const maxmem = configMemBytes(g);
  const maxcpu = configCores(g);
  const maxdisk = configDiskBytes(g);
  const rows = times.map((t): RrdPoint => {
    if (!runningAt(g, t)) return { time: t, maxcpu, maxmem, maxdisk };
    const s = guestSample(g, t, Math.max(600, step * 2));
    return {
      time: t,
      cpu: s.cpu,
      maxcpu,
      mem: s.mem,
      maxmem,
      disk: s.disk,
      maxdisk,
      netin: s.netin,
      netout: s.netout,
      diskread: s.diskread,
      diskwrite: s.diskwrite,
      pressurecpusome: 30 * s.cpu,
      pressurecpufull: 8 * s.cpu,
      pressureiosome: 0.5 + 2 * Math.abs(wave(g.vmid, t / 900)),
      pressureiofull: 0.2 + 0.5 * Math.abs(wave(g.vmid + 1, t / 900)),
      pressurememorysome: 0,
      pressurememoryfull: 0,
    };
  });
  return cf === "MAX" ? rows.map((r) => peaked(r, step, g.vmid, { cpu: 1, mem: maxmem })) : rows;
}

/** One node's usage at `tS`: its running guests plus the host's own share. */
function nodeSample(host: DemoHost, n: DemoNode, tS: number, scale: number) {
  let cpuCores = 0.15 * n.cpus * 0.05;
  let mem = 5.5 * GiB;
  let netin = 20_000;
  let netout = 8_000;
  for (const g of host.guests) {
    if (g.node !== n.node || !runningAt(g, tS)) continue;
    const s = guestSample(g, tS, scale);
    cpuCores += s.cpu * configCores(g);
    mem += s.mem * 1.04;
    netin += s.netin;
    netout += s.netout;
  }
  const cpu = Math.min(0.99, cpuCores / n.cpus);
  const seed = n.node.length * 1.7;
  return {
    cpu,
    iowait: 0.003 + 0.004 * Math.abs(wave(seed, tS / 400)),
    loadavg: Math.max(0.05, cpuCores * (1 + 0.15 * wave(seed + 1, tS / scale))),
    memused: Math.min(n.memTotal * 0.97, mem),
    netin,
    netout,
  };
}

const rootUsed = (n: DemoNode) => n.rootTotal * 0.44;

export function nodeNow(host: DemoHost, n: DemoNode, nowMs: number) {
  const s = nodeSample(host, n, nowMs / 1000, 90);
  return { ...s, uptime: Math.max(1, Math.floor((nowMs - n.bootedAt) / 1000)), rootUsed: rootUsed(n) };
}

export function nodeRrd(host: DemoHost, n: DemoNode, timeframe: string, nowMs: number, cf = "AVERAGE"): RrdPoint[] {
  const { times, step } = sampleTimes(timeframe, nowMs);
  const rows = times.map((t): RrdPoint => {
    if (t * 1000 < n.bootedAt) return { time: t };
    const s = nodeSample(host, n, t, Math.max(600, step * 2));
    return {
      time: t,
      cpu: s.cpu,
      maxcpu: n.cpus,
      iowait: s.iowait,
      loadavg: s.loadavg,
      memused: s.memused,
      memtotal: n.memTotal,
      memavailable: n.memTotal - s.memused,
      swapused: 312 * MiB,
      swaptotal: 8 * GiB,
      netin: s.netin,
      netout: s.netout,
      rootused: rootUsed(n) + 50 * MiB * wave(1, t / 3600),
      roottotal: n.rootTotal,
      pressurecpusome: 25 * s.cpu,
      pressureiosome: 1 + 3 * Math.abs(wave(4, t / 700)),
      pressureiofull: 0.5 + 1.5 * Math.abs(wave(5, t / 700)),
      pressurememorysome: 0.05,
      pressurememoryfull: 0,
    };
  });
  return cf === "MAX" ? rows.map((r) => peaked(r, step, n.node.length, { cpu: 1, memused: n.memTotal }, 0.3)) : rows; // many guests rarely burst at once
}

// --- storage ------------------------------------------------------------------------------

/** Bytes used on a storage at `tMs`: its base growing steadily (with a little day-to-day
 *  noise), plus the files on it now. */
export function storageUsed(host: DemoHost, st: DemoStorage, tMs: number): number {
  const days = (tMs - st.growthT0) / 86_400_000;
  const noise = st.growth ? st.growth * 0.15 * wave(st.storage.length, tMs / 86_400_000) : 0;
  let files = 0;
  for (const v of st.volumes) files += v.size;
  // Guest disks on this storage (thin: about what is written).
  for (const g of host.guests) {
    for (const [k, v] of Object.entries(g.config)) {
      if (typeof v !== "string" || !/^(scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp)\d*$/.test(k)) continue;
      if (!v.startsWith(`${st.storage}:`) || v.includes("media=cdrom")) continue;
      const m = /size=(\d+(?:\.\d+)?)G/.exec(v);
      if (m) files += Number(m[1]) * GiB * 0.02;
    }
  }
  return Math.min(st.total * 0.995, Math.max(0, st.base + st.growth * days + noise + files));
}

export function storageRrd(host: DemoHost, st: DemoStorage, timeframe: string, nowMs: number): Record<string, number>[] {
  const { times } = sampleTimes(timeframe, nowMs);
  return times.map((t) => ({ time: t, used: storageUsed(host, st, t * 1000), total: st.total }));
}

/** The fit the server would find: the storage's own growth rate. */
export function forecast(host: DemoHost, st: DemoStorage, node: string, nowMs: number): StorageForecast {
  const used = storageUsed(host, st, nowMs);
  const at = Math.floor(nowMs / 1000);
  const base = { node, storage: st.storage, at, used, total: st.total, spanDays: 30, checkedAt: nowMs };
  const steady = st.growth <= st.total * 0.0002 || (st.total - used) / st.growth > 3 * 365;
  if (steady) return { ...base, trend: "steady", bytesPerDay: st.growth, full90At: null, full100At: null, daysTo90: null, daysTo100: null };
  const days = (target: number) => Math.max(0, (target - used) / st.growth);
  const d90 = days(st.total * 0.9);
  const d100 = days(st.total);
  return {
    ...base,
    trend: "growing",
    bytesPerDay: st.growth,
    daysTo90: Math.round(d90 * 10) / 10,
    daysTo100: Math.round(d100 * 10) / 10,
    full90At: at + Math.round(d90 * DAY_S),
    full100At: at + Math.round(d100 * DAY_S),
  };
}
