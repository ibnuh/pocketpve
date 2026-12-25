/** Multi-select in the desktop guest table: which rows are selected, and what a bulk action
 *  may do with them. Pure, so the rules that decide what touches a real server are tested. */
import type { NodeStorage } from "./storage-queries.ts";
import { supportsBackup } from "./guest-queries.ts";
import { POWER_ACTIONS, guestName } from "./guests.ts";
import type { PowerAction } from "./guests.ts";
import type { AuthedMe, GuestResource, GuestType } from "./pve-types.ts";
import { mutationBlock } from "./queries.ts";

// --- selection ------------------------------------------------------------------------------

/** Templates cannot be started or stopped, so they get no checkbox. */
export const selectable = (g: Pick<GuestResource, "template">): boolean => !g.template;

/** The selection limited to the rows on screen (`order`): a hidden guest must never stay
 *  selected. Returns `selected` itself when nothing falls away. */
export function visibleSelection(selected: ReadonlySet<string>, order: readonly string[]): ReadonlySet<string> {
  const shown = new Set(order);
  const kept = [...selected].filter((id) => shown.has(id));
  return kept.length === selected.size ? selected : new Set(kept);
}

/** One click on a row's checkbox. With shift, every row from `anchor` (the last one clicked,
 *  if still shown) to this one takes the same state. */
export function toggleSelection(
  selected: ReadonlySet<string>,
  order: readonly string[],
  id: string,
  checked: boolean,
  anchor?: string,
  shift = false,
): Set<string> {
  const to = order.indexOf(id);
  const from = shift && anchor !== undefined ? order.indexOf(anchor) : -1;
  const ids = to >= 0 && from >= 0 ? order.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
  const next = new Set(selected);
  for (const x of ids) {
    if (checked) next.add(x);
    else next.delete(x);
  }
  return next;
}

export type HeaderState = "none" | "some" | "all";

export function headerState(order: readonly string[], selected: ReadonlySet<string>): HeaderState {
  const n = order.filter((id) => selected.has(id)).length;
  return n === 0 ? "none" : n === order.length ? "all" : "some";
}

// --- the plan -------------------------------------------------------------------------------

export type BulkAction = PowerAction | "backup";

/** A guest as the user saw it when the dialog opened. */
export interface Listed {
  id: string;
  vmid: number;
  type: GuestType;
  name: string;
}

export const listGuests = (guests: readonly GuestResource[]): Listed[] =>
  guests.map((g) => ({ id: g.id, vmid: g.vmid, type: g.type, name: guestName(g) }));

export interface Skipped extends Listed {
  reason: string;
}

export interface BulkPlan {
  /** LIVE guests the action goes to. */
  act: GuestResource[];
  skip: Skipped[];
}

/** Why the action cannot go to this guest now, in a few words. */
export function skipReason(action: BulkAction, g: GuestResource, me: AuthedMe | undefined): string | undefined {
  if (!me) return "not signed in";
  // A backup is the one change a protected guest allows (see backupRequests).
  if (mutationBlock(me)) return "read-only server";
  if (action !== "backup" && mutationBlock(me, g.vmid)) return "protected";
  if (g.template) return "a template";
  if (g.lock) return `locked (${g.lock})`;
  if (action !== "backup" && !POWER_ACTIONS.find((a) => a.action === action)?.when(g))
    return action === "start" ? "already running" : "not running";
  return undefined;
}

export interface PlanLimits {
  /** Ids of the rows on screen: nothing hidden is acted on. */
  visible?: ReadonlySet<string>;
  /** Ids the dialog listed to act on when it opened: nothing else is ever added. */
  approved?: ReadonlySet<string>;
}

/** Splits the listed guests into those to act on and those to leave alone, from live data. */
export function planBulk(
  action: BulkAction,
  listed: readonly Listed[],
  live: readonly GuestResource[],
  me: AuthedMe | undefined,
  { visible, approved }: PlanLimits = {},
): BulkPlan {
  const byId = new Map(live.map((g) => [g.id, g]));
  const plan: BulkPlan = { act: [], skip: [] };
  for (const l of listed) {
    const g = byId.get(l.id);
    let reason: string | undefined;
    if (!g) reason = "no longer on this host";
    // The same id under another name may be a new guest that reused the number.
    else if (guestName(g) !== l.name) reason = "renamed or replaced";
    else
      reason =
        skipReason(action, g, me) ??
        (visible && !visible.has(l.id) ? "no longer in the list" : undefined) ??
        (approved && !approved.has(l.id) ? "changed while this was open" : undefined);
    if (g && !reason) plan.act.push(g);
    else plan.skip.push({ ...l, reason: reason ?? "no longer on this host" });
  }
  return plan;
}

// --- backup ---------------------------------------------------------------------------------

export type BackupMode = "snapshot" | "suspend" | "stop";

export const BACKUP_MODES: { value: BackupMode; label: string; hint: string; interrupts: boolean }[] = [
  { value: "snapshot", label: "Snapshot", hint: "No downtime: copies a point-in-time view while the guest keeps running.", interrupts: false },
  { value: "suspend", label: "Suspend", hint: "Pauses the guest during the copy for a more consistent result.", interrupts: true },
  { value: "stop", label: "Stop", hint: "Shuts the guest down, backs it up, then starts it again. Most consistent, longest downtime.", interrupts: true },
];

export const hasProtected = (guests: readonly GuestResource[], me: AuthedMe | undefined): boolean =>
  guests.some((g) => !!me?.protectedVmids.includes(g.vmid));

/** Storages that accept backups on EVERY one of these nodes' storage lists, with the least
 *  free space any of them reports. */
export function backupStorages(perNode: readonly (readonly NodeStorage[])[]): NodeStorage[] {
  const usable = perNode.map((list) => list.filter((s) => supportsBackup(s) && s.enabled !== 0 && s.active !== 0));
  const [first, ...rest] = usable;
  return (first ?? []).flatMap((s) => {
    const all = [s, ...rest.map((list) => list.find((x) => x.storage === s.storage))];
    if (all.some((x) => !x)) return [];
    const free = all.flatMap((x) => (x?.avail === undefined ? [] : [x.avail]));
    return [{ ...s, ...(free.length ? { avail: Math.min(...free) } : {}) }];
  });
}

export interface BackupRequest {
  node: string;
  guests: GuestResource[];
  body: { vmid: string; storage: string; mode: BackupMode; compress: "zstd"; "notes-template": string; remove: 0 };
}

/** One vzdump task per node, so guests are backed up one after another instead of all at
 *  once. Never prunes (`remove=0`, no `prune-backups`), and any protected guest makes the
 *  whole run snapshot mode: the server refuses anything else for it. */
export function backupRequests(
  guests: readonly GuestResource[],
  storage: string,
  mode: BackupMode,
  me: AuthedMe | undefined,
): BackupRequest[] {
  const sendMode: BackupMode = hasProtected(guests, me) ? "snapshot" : mode;
  const nodes = [...new Set(guests.map((g) => g.node))].sort();
  return nodes.map((node) => {
    const own = guests.filter((g) => g.node === node).sort((a, b) => a.vmid - b.vmid);
    return {
      node,
      guests: own,
      body: { vmid: own.map((g) => g.vmid).join(","), storage, mode: sendMode, compress: "zstd", "notes-template": "{{guestname}}", remove: 0 },
    };
  });
}

// --- sending --------------------------------------------------------------------------------

/** Sends one request after another. A failure does not stop the rest; `stillHere` turning
 *  false (the user switched hosts) does, before the next request goes out. */
export async function sendInOrder<T>(
  items: readonly T[],
  send: (item: T) => Promise<boolean>,
  stillHere: () => boolean,
): Promise<{ failed: T[]; unsent: T[] }> {
  const failed: T[] = [];
  for (const [i, item] of items.entries()) {
    if (!stillHere()) return { failed, unsent: items.slice(i) };
    if (!(await send(item))) failed.push(item);
  }
  return { failed, unsent: [] };
}
