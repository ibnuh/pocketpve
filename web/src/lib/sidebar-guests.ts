/** The guest list of the desktop sidebar, out of the shared resources answer. */
import { guestName } from "./guests.ts";
import { isGuest } from "./pve-types.ts";
import type { ClusterResource, GuestType } from "./pve-types.ts";

export interface SidebarGuest {
  id: string;
  type: GuestType;
  vmid: number;
  name: string;
  status: string;
  node: string;
  template: boolean;
}

/** Only what a row draws, so a poll that moves just usage leaves every object, and the list, as
 *  it was. In the order of the answer: to sort 1000 names takes longer than all else a poll does. */
export const sidebarRows = (resources: ClusterResource[]): SidebarGuest[] =>
  resources
    .filter(isGuest)
    .map((g) => ({ id: g.id, type: g.type, vmid: g.vmid, name: guestName(g), status: g.status ?? "unknown", node: g.node, template: !!g.template }));

/** By node (one group per node of a cluster), then by name. Not by state: a row stays where it
 *  is when its guest starts or stops, so it is found where it was last time. */
export function sidebarGuests(rows: readonly SidebarGuest[]): SidebarGuest[] {
  return [...rows]
    .sort((a, b) => a.node.localeCompare(b.node) || a.name.localeCompare(b.name, undefined, { numeric: true }) || a.vmid - b.vmid);
}

/** One line of the sidebar list: a node's heading, or a guest. */
export type SidebarLine = { node: string } | { guest: SidebarGuest };

/** Pixels each line takes. `SidebarGuests` draws them with these heights. */
export const GUEST_LINE = 33;
export const NODE_LINE = 26;

/** Lists up to this long are drawn whole: find in page and screen readers get all of them. */
const DRAW_ALL = 100;
/** Lines are added and dropped by this many, so scrolling does not draw on every event. */
const STEP = 20;

export function sidebarLines(guests: readonly SidebarGuest[], byNode: boolean): SidebarLine[] {
  return guests.flatMap((guest, i): SidebarLine[] => (byNode && guest.node !== guests[i - 1]?.node ? [{ node: guest.node }, { guest }] : [{ guest }]));
}

/** Where each line starts, and last the height of them all. */
export function lineTops(lines: readonly SidebarLine[]): number[] {
  const tops = [0];
  for (const l of lines) tops.push(tops.at(-1)! + ("node" in l ? NODE_LINE : GUEST_LINE));
  return tops;
}

/** The lines to draw, `[from, to)`, when the pixels `top` to `bottom` of the list are in view:
 *  those, and at least STEP more on either side. */
export function drawnLines(tops: readonly number[], top: number, bottom: number): [from: number, to: number] {
  const n = tops.length - 1;
  if (n <= DRAW_ALL) return [0, n];
  const at = (y: number) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid + 1]! <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return [Math.max(0, (Math.floor(at(top) / STEP) - 1) * STEP), Math.min(n, (Math.floor(at(bottom) / STEP) + 2) * STEP)];
}
