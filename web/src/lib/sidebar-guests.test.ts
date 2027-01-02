import { replaceEqualDeep } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { ClusterResource } from "./pve-types.ts";
import { drawnLines, GUEST_LINE, lineTops, NODE_LINE, sidebarGuests, sidebarLines, sidebarRows } from "./sidebar-guests.ts";

const guest = (vmid: number, name: string, o: Record<string, unknown> = {}) =>
  ({ id: `lxc/${vmid}`, type: "lxc", vmid, name, node: "pve", status: "running", cpu: 0.1, ...o }) as ClusterResource;
const node = { id: "node/pve", type: "node", node: "pve", status: "online" } as ClusterResource;

describe("sidebarGuests", () => {
  it("lists guests by node, then name, whatever their state", () => {
    const rows = sidebarGuests(sidebarRows([node, guest(103, "web10"), guest(102, "web2", { status: "stopped" }), guest(101, "", { node: "pve2" }), guest(100, "zeta", { template: 1 })]));
    expect(rows.map((r) => [r.node, r.name, r.status, r.template])).toEqual([
      ["pve", "web2", "stopped", false],
      ["pve", "web10", "running", false],
      ["pve", "zeta", "running", true],
      ["pve2", "CT 101", "running", false],
    ]);
  });

  it("keeps the rows as they were when only usage moved", () => {
    const before = sidebarRows([guest(100, "a"), guest(101, "b")]);
    const after = replaceEqualDeep(before, sidebarRows([guest(100, "a", { cpu: 0.9 }), guest(101, "b", { cpu: 0.2 })]));
    expect(after).toBe(before);
  });
});

describe("the lines that are drawn", () => {
  const many = (n: number) => sidebarGuests(sidebarRows(Array.from({ length: n }, (_, i) => guest(100 + i, `g${i}`, { node: i < n / 2 ? "pve" : "pve2" }))));

  it("has a heading per node, only when asked", () => {
    const lines = sidebarLines(many(4), true);
    expect(lines.map((l) => ("node" in l ? l.node : l.guest.name))).toEqual(["pve", "g0", "g1", "pve2", "g2", "g3"]);
    expect(lineTops(lines).at(-1)).toBe(2 * NODE_LINE + 4 * GUEST_LINE);
    expect(sidebarLines(many(4), false)).toHaveLength(4);
  });

  it("draws a list of up to 100 lines whole", () => {
    expect(drawnLines(lineTops(sidebarLines(many(100), false)), 0, 0)).toEqual([0, 100]);
    expect(drawnLines([0], 0, 500)).toEqual([0, 0]);
  });

  it("covers what is in view with 20 lines to spare, wherever a long list is scrolled", () => {
    const tops = lineTops(sidebarLines(many(1000), true));
    const n = tops.length - 1;
    for (let y = -400; y < tops[n]! + 400; y += 97) {
      const [from, to] = drawnLines(tops, y, y + 700);
      expect(from === 0 || tops[from + 20]! <= y).toBe(true);
      expect(to === n || tops[to - 20]! >= y + 700).toBe(true);
      expect(to - from).toBeLessThanOrEqual(100);
    }
  });
});
