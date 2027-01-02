/** What React draws of a guest in the list: everything but its CPU and memory, which move with every
 *  poll and are written by `guest-figures`. Pure. */
import { formatUptime } from "./format.ts";
import { isRunning } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";

/** Where the list's meters turn amber and red. */
export const CPU_LEVELS = { warnAt: 0.8, critAt: 0.95 };
export const MEM_LEVELS = { warnAt: 0.85, critAt: 0.95 };

/** `table` is the desktop table, which has a longer uptime. */
export function sameGuestRow(a: GuestResource, b: GuestResource, table = false): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.type === b.type &&
      a.vmid === b.vmid &&
      a.node === b.node &&
      a.name === b.name &&
      a.status === b.status &&
      a.template === b.template &&
      a.lock === b.lock &&
      a.tags === b.tags &&
      a.maxdisk === b.maxdisk &&
      (a.uptime === b.uptime || !isRunning(a) || formatUptime(a.uptime, !table) === formatUptime(b.uptime, !table)))
  );
}

/** Whether two answers give the same rows in the same order. */
export const sameGuestRows = (a: readonly GuestResource[], b: readonly GuestResource[], table = false): boolean =>
  a === b || (a.length === b.length && a.every((g, i) => sameGuestRow(g, b[i]!, table)));
