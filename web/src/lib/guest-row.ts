/** What a row of the guest list shows of its guest, so that a poll redraws only the rows
 *  whose text or colour moved. The raw CPU and memory numbers differ on every poll while the
 *  screen shows rounded percentages. Pure. */
import { usageLevel } from "../components/ui/Meter.tsx";
import { formatBytes, formatBytesPair, formatPercent, formatUptime, ratio } from "./format.ts";
import { isRunning } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";

/** Where the list's meters turn amber and red. */
export const CPU_LEVELS = { warnAt: 0.8, critAt: 0.95 };
export const MEM_LEVELS = { warnAt: 0.85, critAt: 0.95 };

const usage = (v: number | undefined, at: typeof CPU_LEVELS) => [formatPercent(v), usageLevel(v, at.warnAt, at.critAt)];

/** `table` is the desktop table, which also shows sizes and a longer uptime. */
function drawn(g: GuestResource, table: boolean): unknown[] {
  const running = isRunning(g);
  return [
    g.id,
    g.type,
    g.vmid,
    g.node,
    g.name,
    g.status,
    g.template,
    g.lock,
    g.tags,
    ...(running ? [formatUptime(g.uptime, !table), ...usage(g.cpu, CPU_LEVELS), ...usage(ratio(g.mem, g.maxmem), MEM_LEVELS)] : []),
    ...(table ? [g.maxdisk && formatBytes(g.maxdisk), running && formatBytesPair(g.mem, g.maxmem)] : []),
  ];
}

export function sameGuestRow(a: GuestResource, b: GuestResource, table = false): boolean {
  if (a === b) return true;
  const x = drawn(a, table);
  const y = drawn(b, table);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}
