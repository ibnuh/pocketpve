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

/** By node (one group per node of a cluster), then by name. Not by state: a row stays where it
 *  is when its guest starts or stops, so it is found where it was last time. Only what a row
 *  draws is kept, so a poll that moves just usage leaves every object as it was. */
export function sidebarGuests(resources: ClusterResource[]): SidebarGuest[] {
  return resources
    .filter(isGuest)
    .map((g) => ({ id: g.id, type: g.type, vmid: g.vmid, name: guestName(g), status: g.status ?? "unknown", node: g.node, template: !!g.template }))
    .sort((a, b) => a.node.localeCompare(b.node) || a.name.localeCompare(b.name, undefined, { numeric: true }) || a.vmid - b.vmid);
}
