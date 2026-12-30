import { replaceEqualDeep } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { ClusterResource } from "./pve-types.ts";
import { sidebarGuests } from "./sidebar-guests.ts";

const guest = (vmid: number, name: string, o: Record<string, unknown> = {}) =>
  ({ id: `lxc/${vmid}`, type: "lxc", vmid, name, node: "pve", status: "running", cpu: 0.1, ...o }) as ClusterResource;
const node = { id: "node/pve", type: "node", node: "pve", status: "online" } as ClusterResource;

describe("sidebarGuests", () => {
  it("lists guests by node, then name, whatever their state", () => {
    const rows = sidebarGuests([node, guest(103, "web10"), guest(102, "web2", { status: "stopped" }), guest(101, "", { node: "pve2" }), guest(100, "zeta", { template: 1 })]);
    expect(rows.map((r) => [r.node, r.name, r.status, r.template])).toEqual([
      ["pve", "web2", "stopped", false],
      ["pve", "web10", "running", false],
      ["pve", "zeta", "running", true],
      ["pve2", "CT 101", "running", false],
    ]);
  });

  it("keeps the rows as they were when only usage moved", () => {
    const before = sidebarGuests([guest(100, "a"), guest(101, "b")]);
    const after = replaceEqualDeep(before, sidebarGuests([guest(100, "a", { cpu: 0.9 }), guest(101, "b", { cpu: 0.2 })]));
    expect(after).toBe(before);
  });
});
