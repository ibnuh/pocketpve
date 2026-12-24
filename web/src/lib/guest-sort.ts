/** The order of the guest list: the phone rows and the desktop table. Pure. */
import { guestName } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";

export type GuestSort = "name" | "vmid" | "cpu" | "mem";
export type SortDir = "asc" | "desc";
/** Names and ids read upwards; for load the busiest guests come first. */
export const DEFAULT_DIR: Record<GuestSort, SortDir> = { name: "asc", vmid: "asc", cpu: "desc", mem: "desc" };

// One collator for every comparison: building one per call is most of what a sort by name costs.
const collator = new Intl.Collator(undefined, { numeric: true });
const byName = (a: GuestResource, b: GuestResource) => collator.compare(guestName(a), guestName(b)) || a.vmid - b.vmid;

const ASCENDING_OR_BUSIEST: Record<GuestSort, (a: GuestResource, b: GuestResource) => number> = {
  name: byName,
  vmid: (a, b) => a.vmid - b.vmid,
  cpu: (a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || byName(a, b),
  mem: (a, b) => (b.mem ?? 0) - (a.mem ?? 0) || byName(a, b),
};

/** A sorted copy. By name, templates follow the real guests in either direction: they are
 *  what guests are made from, not something to look after. */
export function sortGuests(list: readonly GuestResource[], sort: GuestSort, dir: SortDir): GuestResource[] {
  const out = [...list].sort(ASCENDING_OR_BUSIEST[sort]);
  if (dir !== DEFAULT_DIR[sort]) out.reverse();
  if (sort === "name") out.sort((a, b) => Number(!!a.template) - Number(!!b.template));
  return out;
}
