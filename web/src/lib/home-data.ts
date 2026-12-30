/** Selectors for the single-host Home's guest sections. Each one reduces the shared resources
 *  answer to exactly what a section draws; React Query structurally shares the result, so a
 *  poll leaves unchanged counts and rows identical and their memoised components skip. */
import { formatBytes, formatPercent, ratio } from "./format.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "./guests.ts";
import { isGuest } from "./pve-types.ts";
import type { ClusterResource } from "./pve-types.ts";

export interface GuestCounts {
  running: number;
  stopped: number;
  qemu: number;
  lxc: number;
}

/** The four count tiles (templates are not guests here). */
export function guestCounts(resources: ClusterResource[]): GuestCounts {
  const real = resources.filter(isGuest).filter((g) => !g.template);
  return {
    running: real.filter(isRunning).length,
    stopped: real.filter((g) => !isRunning(g)).length,
    qemu: real.filter((g) => g.type === "qemu").length,
    lxc: real.filter((g) => g.type === "lxc").length,
  };
}

export type ConsumerRank = "cpu" | "mem";

/** One "Top consumers" row as drawn: the meter value stays raw (its width), the text formatted. */
export interface ConsumerRowData {
  id: string;
  path: string;
  kind: string;
  name: string;
  value: number | undefined;
  text: string;
}

/** The running guests using the most CPU or memory, ties by id; five unless asked for more. */
export function topConsumers(resources: ClusterResource[], by: ConsumerRank, limit = 5): ConsumerRowData[] {
  const key = (g: { cpu?: number; mem?: number }) => (by === "cpu" ? (g.cpu ?? 0) : (g.mem ?? 0));
  return resources
    .filter(isGuest)
    .filter(isRunning)
    .sort((a, b) => key(b) - key(a) || a.vmid - b.vmid)
    .slice(0, limit)
    .map((g) => ({
      id: g.id,
      path: guestPath(g),
      kind: GUEST_KIND[g.type].short,
      name: guestName(g),
      value: by === "cpu" ? g.cpu : ratio(g.mem, g.maxmem),
      text: by === "cpu" ? formatPercent(g.cpu) : formatBytes(g.mem),
    }));
}

export const topByCpu = (r: ClusterResource[]): ConsumerRowData[] => topConsumers(r, "cpu");
export const topByMem = (r: ClusterResource[]): ConsumerRowData[] => topConsumers(r, "mem");
