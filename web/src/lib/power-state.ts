/** What a finished power task left a guest in, ahead of the resources poll.
 *
 *  Proxmox refreshes `cluster/resources` only about every 10 s. Without this, "Start CT 104"
 *  is done while the lists still show it stopped, with a Start button, for that long. */
import { heldOf, hold } from "./delta.ts";
import { isGuest } from "./pve-types.ts";
import type { ClusterResource } from "./pve-types.ts";

type Outcome = "running" | "stopped";
const OUTCOME: Record<string, Outcome> = {
  qmstart: "running",
  vzstart: "running",
  qmstop: "stopped",
  qmshutdown: "stopped",
  vzstop: "stopped",
  vzshutdown: "stopped",
};

/** After this the poll is right whatever it says: the guest may have stopped by itself. */
const TRUST_MS = 15_000;

/** By VMID, unique in a cluster. Of the selected host only. */
const known = new Map<number, { status: Outcome; at: number }>();

/** Remembers the outcome of a task that ended well. False when it says nothing about power. */
export function notePowerTask(type: string, id: string, now = Date.now()): boolean {
  const status = OUTCOME[type];
  if (!status || !/^\d+$/.test(id)) return false;
  known.set(Number(id), { status, at: now });
  return true;
}

export const forgetPowerTasks = (): void => known.clear();

/** The rows with those outcomes in place of older states. */
export function withPowerTasks(rows: ClusterResource[], now = Date.now()): ClusterResource[] {
  for (const [vmid, k] of known) if (now - k.at >= TRUST_MS) known.delete(vmid);
  if (known.size === 0) return rows;
  const shown = rows.map((r) => {
    const k = isGuest(r) ? known.get(r.vmid) : undefined;
    if (!k || r.status === k.status) return r;
    // Its usage belongs to the state it is no longer in.
    return { ...r, status: k.status, uptime: 0, cpu: 0, mem: 0 };
  });
  hold(shown, heldOf(rows));
  return shown;
}
