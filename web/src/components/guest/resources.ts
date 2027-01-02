/** Pure helpers for editing a guest's CPU, memory and disk sizes (no React, no fetch):
 *  reading the config into a form, validating it against the node, turning it into the
 *  `PUT config` body, predicting whether a change applies now or after a reboot, and the
 *  size math of a disk grow. Tested in resources.test.ts. */
import type { GuestType } from "../../lib/pve-types.ts";
import { toNum } from "../../lib/storage-queries.ts";
import { parseDisk, parseMemoryMiB, parseProps } from "./parse.ts";

export { parseMemoryMiB };

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

// --- memory ---------------------------------------------------------------------------

/** New `memory` value that keeps any other property of the original ("max=..."). */
export function memoryValue(original: unknown, mib: number): string | number {
  if (typeof original !== "string") return mib;
  const p = parseProps(original);
  if (p.order.length === 0) return mib;
  const rest = p.order.filter((k) => k !== "current").map((k) => `${k}=${p.props[k]}`);
  return [`current=${mib}`, ...rest].join(",");
}

/** 512 -> "512 MiB", 1024 -> "1 GiB", 1536 -> "1.5 GiB", 6144 -> "6 GiB". */
export function formatMiB(mib: number | undefined): string {
  if (mib === undefined || !Number.isFinite(mib)) return "–";
  if (mib >= 1024) {
    const g = mib / 1024;
    return `${Number.isInteger(g) ? g : Number(g.toFixed(2))} GiB`;
  }
  return `${mib} MiB`;
}

/** Step size of the memory stepper: fine at the low end, whole GiB above 4 GiB. */
function memStep(v: number, dir: 1 | -1): number {
  const probe = dir === 1 ? v : v - 1;
  return probe < 1024 ? 128 : probe < 4096 ? 512 : 1024;
}

/** Next stop of a memory stepper: the next multiple of the step in that direction. */
export function stepMemory(v: number, dir: 1 | -1, min: number, max: number): number {
  const s = memStep(v, dir);
  const next = dir === 1 ? Math.floor(v / s) * s + s : Math.ceil(v / s) * s - s;
  return Math.min(max, Math.max(min, next));
}

/** Tappable quick values between `min` and `max` MiB. */
export function memoryPresets(max: number, min = 0): number[] {
  return [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072].filter((m) => m <= max && m >= min);
}

// --- typed values ---------------------------------------------------------------------

/** How a stepper's value is typed: in the unit it shows. */
export interface TypedUnit {
  /** Shown beside the field while typing. */
  suffix?: string;
  /** Value units in one typed unit: 1024 for GiB on a value in MiB. */
  scale?: number;
  /** Allow a fraction on the keyboard. */
  decimal?: boolean;
  /** The finest value Proxmox takes, in value units. */
  round?: number;
}

export const memoryUnit = (mib: number): TypedUnit => (mib >= 1024 ? { suffix: "GiB", scale: 1024, decimal: true } : { suffix: "MiB" });

/** The number in the field's unit: 4096 MiB reads "4". */
export const toTyped = (value: number, { scale = 1 }: TypedUnit): string => String(Math.round((value / scale) * 100) / 100);

/** The value for what was typed, rounded and held between `min` and `max`; undefined for no number. */
export function fromTyped(text: string, { scale = 1, round = 1 }: TypedUnit, min: number, max: number): number | undefined {
  const t = text.trim().replace(",", ".");
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) return undefined;
  const rounded = Math.round((Math.round((n * scale) / round) * round) * 1000) / 1000;
  return Math.min(max, Math.max(min, rounded));
}

// --- hotplug --------------------------------------------------------------------------

/** QEMU `hotplug`: unset or "1" means network,disk,usb; "0" means none. */
export function parseHotplug(v: unknown): Set<string> {
  if (v === undefined || v === null || v === "" || String(v) === "1") return new Set(["network", "disk", "usb"]);
  if (String(v) === "0") return new Set();
  return new Set(
    String(v)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export type ApplyTiming = "now" | "reboot";

/** When a change of `key` takes effect. Mirrors PVE's vmconfig_hotplug_pending: on a
 *  running VM only cpulimit, balloon, vcpus (cpu hotplug) and memory (memory hotplug +
 *  NUMA) are applied live; cores and sockets always wait for a restart. A running
 *  container applies all of these live; a stopped guest applies everything at once. */
export function applyTiming(type: GuestType, running: boolean, cfg: Record<string, unknown>, key: string): ApplyTiming {
  if (!running || type === "lxc") return "now";
  const hot = parseHotplug(cfg.hotplug);
  switch (key) {
    case "cpulimit":
    case "balloon":
      return "now";
    case "vcpus":
      return hot.has("cpu") ? "now" : "reboot";
    case "memory":
      return hot.has("memory") && Number(cfg.numa ?? 0) === 1 ? "now" : "reboot";
    default:
      return "reboot";
  }
}

// --- the CPU / memory form ------------------------------------------------------------

export interface ResourceForm {
  /** lxc: 0 = no limit (all host cores, the key is removed). */
  cores: number;
  /** qemu only */
  sockets: number;
  /** qemu with cpu hotplug: vCPUs online, 0 = all (key removed). */
  vcpus: number;
  /** 0 = unlimited (key removed). */
  cpulimit: number;
  /** MiB */
  memory: number;
  /** qemu: minimum memory with ballooning on; undefined = ballooning is off (balloon=0). */
  balloon: number | undefined;
  /** lxc: MiB */
  swap: number;
}

export interface NodeLimits {
  /** Logical CPUs of the node. */
  cpus?: number | undefined;
  /** MiB of RAM of the node. */
  memMiB?: number | undefined;
}

/** Is the balloon device on? Unset means on, with the minimum equal to memory. */
export function ballooning(cfg: Record<string, unknown>): boolean {
  return toNum(cfg.balloon) !== 0;
}

export function formFromConfig(type: GuestType, cfg: Record<string, unknown>): ResourceForm {
  const memory = parseMemoryMiB(cfg.memory) ?? 512;
  return {
    cores: toNum(cfg.cores) ?? (type === "qemu" ? 1 : 0),
    sockets: toNum(cfg.sockets) ?? 1,
    vcpus: toNum(cfg.vcpus) ?? 0,
    cpulimit: toNum(cfg.cpulimit) ?? 0,
    memory,
    balloon: type === "qemu" && ballooning(cfg) ? (toNum(cfg.balloon) ?? memory) : undefined,
    swap: toNum(cfg.swap) ?? 512,
  };
}

/** Total vCPUs the form gives the guest (lxc without a core limit: all node cpus). */
export function totalCpus(type: GuestType, f: ResourceForm, limits: NodeLimits): number {
  if (type === "qemu") return f.cores * f.sockets;
  return f.cores || limits.cpus || 1;
}

/** Field errors, keyed like the PVE parameter they belong to. */
export function resourceErrors(type: GuestType, f: ResourceForm, limits: NodeLimits): Record<string, string> {
  const e: Record<string, string> = {};
  const int = (n: number) => Number.isInteger(n);
  if (type === "qemu") {
    if (!int(f.cores) || f.cores < 1) e.cores = "At least 1 core.";
    if (!int(f.sockets) || f.sockets < 1 || f.sockets > 4) e.sockets = "1 to 4 sockets.";
    else if (limits.cpus && f.cores * f.sockets > limits.cpus)
      e.cores = `${f.cores * f.sockets} vCPUs is more than the ${limits.cpus} CPUs of the host.`;
    if (f.vcpus && f.vcpus > f.cores * f.sockets) e.vcpus = `At most ${f.cores * f.sockets} (cores × sockets).`;
  } else {
    if (!int(f.cores) || f.cores < 0) e.cores = "Whole cores only.";
    else if (limits.cpus && f.cores > limits.cpus) e.cores = `The host has ${limits.cpus} CPUs.`;
  }
  const cpus = totalCpus(type, f, limits);
  if (!(f.cpulimit >= 0) || f.cpulimit > 128) e.cpulimit = "0 (unlimited) to 128.";
  else if (f.cpulimit > cpus) e.cpulimit = `At most ${cpus}, the guest's vCPU count.`;

  if (!int(f.memory) || f.memory < 16) e.memory = "At least 16 MiB.";
  else if (limits.memMiB && f.memory > limits.memMiB) e.memory = `The host has ${formatMiB(limits.memMiB)} of RAM.`;
  if (f.balloon !== undefined) {
    if (!int(f.balloon) || f.balloon < 16) e.balloon = "At least 16 MiB.";
    else if (f.balloon > f.memory) e.balloon = `At most the memory (${formatMiB(f.memory)}).`;
  }
  if (type === "lxc" && (!int(f.swap) || f.swap < 0)) e.swap = "0 MiB or more.";
  return e;
}

/** The errors that keep the form from being saved: not those the configuration already has
 *  as it is. Proxmox accepts more than the form offers (5 sockets, a CPU limit above the
 *  vCPUs), and such a value must not stop another from being changed. */
export function newErrors(type: GuestType, cfg: Record<string, unknown>, f: ResourceForm, limits: NodeLimits): Record<string, string> {
  const before = formFromConfig(type, cfg);
  const had = resourceErrors(type, before, limits);
  return Object.fromEntries(
    Object.entries(resourceErrors(type, f, limits)).filter(([key, text]) => had[key] !== text || f[key as keyof ResourceForm] !== before[key as keyof ResourceForm]),
  );
}

/** The `PUT config` body for what changed: only touched keys, removals in one `delete`. */
export function resourceChanges(type: GuestType, cfg: Record<string, unknown>, f: ResourceForm): Record<string, string | number> {
  const before = formFromConfig(type, cfg);
  const out: Record<string, string | number> = {};
  const del: string[] = [];
  const setOrDelete = (key: string, value: number, removeWhenZero: boolean) => {
    if (removeWhenZero && value === 0) {
      if (cfg[key] !== undefined) del.push(key);
    } else out[key] = value;
  };
  if (f.cores !== before.cores) setOrDelete("cores", f.cores, type === "lxc");
  if (type === "qemu" && f.sockets !== before.sockets) out.sockets = f.sockets;
  if (type === "qemu" && f.vcpus !== before.vcpus) setOrDelete("vcpus", f.vcpus, true);
  if (f.cpulimit !== before.cpulimit) setOrDelete("cpulimit", f.cpulimit, true);
  if (f.memory !== before.memory) out.memory = memoryValue(cfg.memory, f.memory);
  if (type === "qemu" && f.balloon !== undefined) {
    // Unset balloon means "minimum = memory", so a minimum that follows the memory stays unset.
    const explicit = toNum(cfg.balloon);
    if (explicit === undefined ? f.balloon !== f.memory : f.balloon !== explicit) out.balloon = f.balloon;
  }
  if (type === "lxc" && f.swap !== before.swap) out.swap = f.swap;
  if (del.length) out.delete = del.join(",");
  return out;
}

/** Change the memory, keeping balloon <= memory: a minimum equal to the memory (no
 *  ballooning range) follows it, a larger one is clamped down to it. */
export function withMemory(f: ResourceForm, memory: number): ResourceForm {
  const next = { ...f, memory };
  if (next.balloon !== undefined && (next.balloon === f.memory || next.balloon > memory)) next.balloon = memory;
  return next;
}

// --- pending --------------------------------------------------------------------------

/** Pending values read better with units: memory/balloon/swap in MiB/GiB. */
export function describePendingValue(key: string, v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (key === "memory" || key === "balloon" || key === "swap") {
    if (key === "balloon" && v === "0") return "off";
    const m = parseMemoryMiB(v);
    if (m !== undefined) return formatMiB(m);
  }
  if (key === "cpulimit" && v === "0") return "unlimited";
  return v;
}

// --- disks ----------------------------------------------------------------------------

/** "32G" -> bytes. PVE sizes are binary; no unit means bytes. */
export function parseSizeBytes(size: string | undefined): number | undefined {
  if (!size) return undefined;
  const m = /^(\d+(?:\.\d+)?)([KMGT])?$/i.exec(size.trim());
  if (!m) return undefined;
  const mult = { K: KiB, M: MiB, G: GiB, T: TiB }[(m[2] ?? "").toUpperCase() as "K"] ?? 1;
  return Math.round(Number(m[1]) * mult);
}

export interface ResizableDisk {
  key: string;
  storage: string;
  volume: string;
  /** Raw config size ("32G"). */
  size?: string;
  bytes?: number;
}

const QEMU_RESIZABLE = /^(scsi|virtio|sata|ide)\d+$/;

/** Disks that `resize` can grow: storage-backed data disks, rootfs and mount points.
 *  No CD/DVD, cloud-init, EFI/TPM state, unused volumes or bind mounts. */
export function resizableDisks(type: GuestType, cfg: Record<string, unknown>): ResizableDisk[] {
  const out: ResizableDisk[] = [];
  for (const [key, value] of Object.entries(cfg)) {
    const ok = type === "qemu" ? QEMU_RESIZABLE.test(key) : key === "rootfs" || /^mp\d+$/.test(key);
    if (!ok || typeof value !== "string") continue;
    const { storage, volume, kind } = parseDisk(key, value);
    if (!storage || kind === "cdrom" || kind === "cloudinit") continue;
    const disk: ResizableDisk = { key, storage, volume };
    // The size as the config writes it: parseDisk only keeps the readable form.
    const size = parseProps(value).props.size;
    if (size) {
      disk.size = size;
      const b = parseSizeBytes(size);
      if (b !== undefined) disk.bytes = b;
    }
    out.push(disk);
  }
  const rank = (k: string) => (k === "rootfs" ? 0 : 1);
  return out.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key, undefined, { numeric: true }));
}

/** The custom grow field: GiB, decimals allowed. Returns an error text or the GiB. */
export function parseGrowGiB(input: string): { gib: number } | { error: string } {
  const t = input.trim().replace(",", ".").replace(/\s*(g|gb|gib)$/i, "");
  if (t === "") return { error: "Enter how many GiB to add." };
  if (!/^\d+(\.\d+)?$/.test(t)) return { error: "A positive number of GiB, like 8 or 2.5. A disk can only grow." };
  const gib = Number(t);
  if (gib <= 0) return { error: "Must be more than 0 GiB. A disk can only grow." };
  if (gib > 64 * 1024) return { error: "At most 64 TiB at once." };
  if (Math.round(gib * 1024) !== gib * 1024) return { error: "Use steps of 1 MiB at most (up to 3 decimals)." };
  return { gib };
}

/** The `size` parameter: always relative ("+"), whole GiB as G, fractions as M. */
export function growParam(gib: number): string {
  return Number.isInteger(gib) ? `+${gib}G` : `+${Math.round(gib * 1024)}M`;
}

export interface StorageUse {
  used?: number | undefined;
  total?: number | undefined;
}

/** Fraction of the storage in use if the disk grew by `addBytes` and the space were used. */
export function usageAfterGrow(s: StorageUse | undefined, addBytes: number): number | undefined {
  if (!s || !s.total || s.total <= 0 || s.used === undefined) return undefined;
  return (s.used + addBytes) / s.total;
}

export const STORAGE_WARN_AT = 0.9;
/** Storage types that only take the space a disk really uses. */
export const THIN = new Set(["lvmthin", "zfspool", "rbd", "btrfs"]);
