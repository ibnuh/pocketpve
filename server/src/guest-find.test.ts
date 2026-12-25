import { describe, expect, it } from "vitest";
import { reachableAddresses } from "./addresses.ts";
import { ADDRESS_TTL_MS, createGuestFind, type FindSource } from "./guest-find.ts";
import { PveError, type Pve, type PveResult } from "./pve.ts";

const RESOURCES = [
  { type: "node", node: "pve1" },
  { type: "qemu", vmid: 100, node: "pve1", name: "web", status: "running", template: 0, tags: "prod" },
  { type: "qemu", vmid: 103, node: "pve1", name: "noagent", status: "running", template: 0 },
  { type: "lxc", vmid: 101, node: "pve1", name: "db", status: "running" },
  { type: "lxc", vmid: 102, node: "pve1", name: "off", status: "stopped" },
  { type: "storage", storage: "local", node: "pve1" },
];
const CT = [{ name: "lo", inet: "127.0.0.1/8" }, { name: "eth0", inet: "10.0.0.5/24", inet6: "fe80::1/64" }];
const VM = {
  result: [
    { name: "docker0", "ip-addresses": [{ "ip-address": "172.17.0.1" }] },
    { name: "ens18", "ip-addresses": [{ "ip-address": "fd00::2" }, { "ip-address": "10.0.0.4" }, { "ip-address": "169.254.3.4" }] },
  ],
};

const healthy = (path: string): unknown => {
  if (path === "cluster/resources") return RESOURCES;
  if (path.endsWith("/101/interfaces")) return CT;
  if (path.endsWith("/100/agent/network-get-interfaces")) return VM;
  throw new PveError(500, "No QEMU guest agent configured");
};

function host(id: string, handler: (path: string) => unknown): FindSource & { calls: string[] } {
  const calls: string[] = [];
  const pve = {
    async request(_method: string, path: string): Promise<PveResult> {
      calls.push(path);
      return { status: 200, data: await handler(path) };
    },
  } as Pve;
  return { id, pve, calls };
}

const never = () => new Promise<never>(() => {});

describe("reachableAddresses", () => {
  it("leaves out loopback, link-local and container bridges, IPv4 first", () => {
    expect(reachableAddresses(VM)).toEqual(["10.0.0.4", "fd00::2"]);
    expect(reachableAddresses(CT)).toEqual(["10.0.0.5"]);
    expect(reachableAddresses(undefined)).toEqual([]);
  });
});

describe("an odd guest agent reply", () => {
  it("keeps only real addresses, whatever the types", () => {
    const reply = [
      { name: { toString: 1, valueOf: 1 }, "ip-addresses": [{ "ip-address": "10.0.0.9" }, { "ip-address": "not an address" }, { "ip-address": `10.0.0.1${"0".repeat(1000)}` }, { "ip-address": 5 }] },
      { name: "eth1", inet: "999.1.1.1/24", inet6: "fd00::9/64" },
      null,
    ];
    expect(reachableAddresses(reply)).toEqual(["10.0.0.9", "fd00::9"]);
  });

  it("caps what one guest reports", () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ "ip-address": `10.1.${i >> 8}.${i & 255}` }));
    expect(reachableAddresses([{ name: "eth0", "ip-addresses": many }])).toHaveLength(256);
    const ifaces = Array.from({ length: 100 }, (_, i) => ({ name: `eth${i}`, inet: `10.2.0.${i}/24` }));
    expect(reachableAddresses(ifaces)).toHaveLength(64);
  });

  it("does not fail the search for the other guests", async () => {
    // A reply that throws while it is read.
    const bad = [{ name: "eth0", get inet(): string { throw new TypeError("odd"); } }];
    const a = host("a", (path) => (path.endsWith("/101/interfaces") ? bad : healthy(path)));
    const { guests } = await createGuestFind({ hosts: [a] }).read(true);
    expect(guests.find((g) => g.vmid === 100)?.addresses).toEqual(["10.0.0.4", "fd00::2"]);
    expect(guests.find((g) => g.vmid === 101)?.addresses).toBeUndefined();
  });
});

describe("createGuestFind", () => {
  it("lists the guests of every host without asking for addresses", async () => {
    const a = host("a", healthy);
    const b = host("b", healthy);
    const { guests } = await createGuestFind({ hosts: [a, b] }).read(false);
    expect(guests).toHaveLength(8);
    expect(guests[0]).toEqual({ host: "a", type: "qemu", vmid: 100, name: "web", status: "running", node: "pve1", tags: "prod", template: false });
    expect(a.calls).toEqual(["cluster/resources"]);
  });

  it("reads the addresses of running guests once, failures included, for a while", async () => {
    let t = 0;
    const a = host("a", healthy);
    const find = createGuestFind({ hosts: [a], now: () => t });
    const first = await find.read(true);
    expect(first.partial).toBeUndefined();
    expect(Object.fromEntries(first.guests.map((g) => [g.vmid, g.addresses]))).toEqual({ 100: ["10.0.0.4", "fd00::2"], 101: ["10.0.0.5"], 102: undefined, 103: undefined });
    const lookups = () => a.calls.filter((p) => p !== "cluster/resources").length;
    expect(lookups()).toBe(3);
    t += ADDRESS_TTL_MS - 1;
    await find.read(true);
    expect(lookups()).toBe(3);
    t += 1;
    await find.read(true);
    expect(lookups()).toBe(6);
  });

  it("asks a host for two addresses at a time", async () => {
    let now = 0;
    let most = 0;
    const many = Array.from({ length: 7 }, (_, i) => ({ type: "lxc", vmid: 200 + i, node: "pve1", status: "running" }));
    const a = host("a", async (path) => {
      if (path === "cluster/resources") return many;
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 2));
      now--;
      return CT;
    });
    const { guests } = await createGuestFind({ hosts: [a] }).read(true);
    expect(most).toBe(2);
    expect(guests.every((g) => g.addresses)).toBe(true);
  });

  it("answers with what it has when an agent does not", async () => {
    const a = host("a", (path) => (path.endsWith("network-get-interfaces") ? never() : healthy(path)));
    const find = createGuestFind({ hosts: [a], addressWaitMs: 20 });
    const { guests, partial } = await find.read(true);
    expect(partial).toBe(true);
    expect(guests.find((g) => g.vmid === 101)?.addresses).toEqual(["10.0.0.5"]);
    const before = a.calls.length;
    await find.read(true);
    expect(a.calls.length).toBe(before + 1); // the list only: the two agents are still being asked
  });

  it("waits for a silent host once, then not at all until it answers", async () => {
    let up = false;
    const a = host("a", healthy);
    const b = host("b", (path) => (up ? healthy(path) : never()));
    const find = createGuestFind({ hosts: [a, b], hostWaitMs: 300 });
    const first = await find.read(false);
    expect(first.guests.every((g) => g.host === "a")).toBe(true);
    expect(first.unanswered).toEqual(["b"]);
    const started = performance.now();
    await find.read(false);
    expect(performance.now() - started).toBeLessThan(250);
    up = true;
    await find.read(false); // the background read finds it up
    const back = await find.read(false);
    expect(back.guests.some((g) => g.host === "b")).toBe(true);
    expect(back.unanswered).toBeUndefined();
  });

  it("keeps no address answer from a moment when the host was not reached", async () => {
    let cut = true;
    const a = host("a", (path) => {
      if (cut && path !== "cluster/resources") throw new PveError(502, "Proxmox is unreachable (ECONNRESET)", undefined, "unreachable");
      return healthy(path);
    });
    const find = createGuestFind({ hosts: [a] });
    expect((await find.read(true)).guests.some((g) => g.addresses)).toBe(false);
    cut = false;
    expect((await find.read(true)).guests.find((g) => g.vmid === 101)?.addresses).toEqual(["10.0.0.5"]);
  });

  it("does not wait for a host the overview holds to be down", async () => {
    const b = host("b", never);
    const started = performance.now();
    const result = await createGuestFind({ hosts: [b], downSince: () => 1, hostWaitMs: 2000 }).read(true);
    expect(result).toEqual({ guests: [], unanswered: ["b"] });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
