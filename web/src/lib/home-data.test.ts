import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { guestCounts, topByCpu, topConsumers } from "./home-data.ts";
import type { ClusterResource } from "./pve-types.ts";
import { qk } from "./queries.ts";

const GiB = 1024 ** 3;
const guest = (type: "qemu" | "lxc", vmid: number, o: Record<string, unknown> = {}) =>
  ({ id: `${type}/${vmid}`, type, vmid, node: "pve", name: `g${vmid}`, status: "running", cpu: 0.01, mem: GiB, maxmem: 4 * GiB, ...o }) as ClusterResource;

const resources = (cpu101 = 0.5): ClusterResource[] => [
  { id: "node/pve", type: "node", node: "pve", status: "online", cpu: 0.3 } as ClusterResource,
  guest("qemu", 100, { cpu: 0.2, mem: 3 * GiB }),
  guest("lxc", 101, { cpu: cpu101 }),
  guest("lxc", 102, { status: "stopped", cpu: 0 }),
  guest("qemu", 9000, { status: "stopped", template: 1 }),
  { id: "storage/pve/local", type: "storage", storage: "local", node: "pve" } as ClusterResource,
];

describe("guestCounts", () => {
  it("counts guests by state and kind, without templates", () => {
    expect(guestCounts(resources())).toEqual({ running: 2, stopped: 1, qemu: 1, lxc: 2 });
    expect(guestCounts([])).toEqual({ running: 0, stopped: 0, qemu: 0, lxc: 0 });
  });
});

describe("topConsumers", () => {
  it("ranks running guests by CPU or memory, formatted as drawn", () => {
    expect(topConsumers(resources(), "cpu").map((r) => [r.name, r.text])).toEqual([
      ["g101", "50%"],
      ["g100", "20%"],
    ]);
    const mem = topConsumers(resources(), "mem");
    expect(mem.map((r) => r.name)).toEqual(["g100", "g101"]);
    expect(mem[0]).toEqual({ id: "qemu/100", path: "/guests/qemu/100", kind: "VM", name: "g100", value: 0.75, text: "3.00 GiB" });
  });

  it("keeps an unchanged row's identity across polls, so only changed rows re-render", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(qk.resources, resources(0.5));
    const observer = new QueryObserver(client, { queryKey: qk.resources, queryFn: async () => [], select: topByCpu });
    observer.trackProp("data");
    const off = observer.subscribe(() => {});
    const first = observer.getCurrentResult().data!;

    client.setQueryData(qk.resources, resources(0.6));
    const next = observer.getCurrentResult().data!;
    expect(next[0]).not.toBe(first[0]); // g101 moved
    expect(next[1]).toBe(first[1]); // g100 did not
    off();
  });
});
