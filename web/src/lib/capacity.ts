/** "Is there room for another guest or disk?": what has been promised to guests, to set against
 *  what the host has. Pure sums over data the screens already load. */
import { THIN } from "../components/guest/resources.ts";
import { formatBytesPair } from "./format.ts";
import { isRunning } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";
import { toNum } from "./storage-queries.ts";
import type { StorageVolume } from "./storage-queries.ts";

export interface Given {
  /** Bytes. */
  mem: number;
  vcpus: number;
}

export interface GuestPromises {
  /** Guests of the node, templates left out. */
  guests: number;
  running: Given;
  /** As if every guest were started. */
  all: Given;
  /** Containers that may use every thread of the node, left out of `vcpus`. */
  allThreadCts: number;
  /** Guests without a memory or a CPU figure: what is missing is not in the sums. */
  unknown: number;
}

const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;

export function guestPromises(guests: readonly GuestResource[], node: string, threads: number): GuestPromises {
  const out: GuestPromises = { guests: 0, running: { mem: 0, vcpus: 0 }, all: { mem: 0, vcpus: 0 }, allThreadCts: 0, unknown: 0 };
  for (const g of guests) {
    if (g.node !== node || g.template) continue;
    out.guests++;
    // PVE reports every thread of the node for a container with no core limit: not a promise of
    // that many, and indistinguishable from a limit set to all of them.
    const allThreads = g.type === "lxc" && positive(g.maxcpu) && g.maxcpu >= threads;
    if (allThreads) out.allThreadCts++;
    if (!positive(g.maxmem) || !positive(g.maxcpu)) out.unknown++;
    for (const sum of isRunning(g) ? [out.running, out.all] : [out.all]) {
      if (positive(g.maxmem)) sum.mem += g.maxmem;
      if (positive(g.maxcpu) && !allThreads) sum.vcpus += g.maxcpu;
    }
  }
  return out;
}

/** "2.4x": how many times over `have` is given out. */
export const times = (given: number, have: number): string => `${(given / have).toFixed(1)}x`;

/** A vCPU total: whole, or one decimal where a CPU limit is fractional. */
export const formatVcpus = (n: number): string => String(Math.round(n * 10) / 10);

/** "46.0 of 62.7 GiB". */
export const formatOf = (given: number, have: number): string => formatBytesPair(given, have).replace(" / ", " of ");

/** Whether a disk on this storage only takes what is written. Not known for zfspool (its
 *  `sparse` setting) and file storages (format and preallocation), which the screen does not load. */
export const isThinStorage = (type: string | undefined): boolean => type !== undefined && type !== "zfspool" && THIN.has(type);

/** The total size of the guest disks in a storage's full content list. Undefined when there is
 *  none to see, or one without a size, so that a part is never shown as the whole. */
export function provisioned(volumes: readonly StorageVolume[]): number | undefined {
  const sizes = new Map<string, number>();
  for (const v of volumes) {
    if (v.content !== "images" && v.content !== "rootdir") continue;
    const size = toNum(v.size);
    if (size === undefined || size < 0) return undefined;
    sizes.set(v.volid, size);
  }
  let total = 0;
  for (const size of sizes.values()) total += size;
  return total > 0 ? total : undefined;
}
