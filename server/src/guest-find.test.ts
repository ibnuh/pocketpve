import { describe, expect, it } from "vitest";
import { reachableAddresses } from "./addresses.ts";
import { ADDRESS_MAX_AGE_MS, ADDRESS_TTL_MS, createGuestFind, type FindSource } from "./guest-find.ts";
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

  describe("addresses read before", () => {
    const ct = (vmid: number) => ({ type: "lxc", vmid, node: "pve1", status: "running" });
    const at = (address: string) => [{ name: "eth0", inet: `${address}/24` }];
    /** A host whose containers have `addresses`; the ones in `slow` answer only when let go. */
    function lab() {
      let t = 0;
      const addresses = new Map([[200, "192.0.2.1"], [201, "192.0.2.2"]]);
      const slow = new Set<number>();
      const letGo: (() => void)[] = [];
      const a = host("a", async (path) => {
        if (path === "cluster/resources") return [...addresses.keys()].map(ct);
        const vmid = Number(path.split("/")[3]);
        if (slow.has(vmid)) await new Promise<void>((r) => letGo.push(r));
        return at(addresses.get(vmid)!);
      });
      const find = createGuestFind({ hosts: [a], now: () => t, addressWaitMs: 1000 });
      return {
        addresses,
        slow,
        letGo: () => letGo.splice(0).forEach((go) => go()),
        later: (ms: number) => (t += ms),
        reads: () => a.calls.filter((p) => p !== "cluster/resources").length,
        async search() {
          const { guests, partial = false } = await find.read(true);
          return { partial, found: Object.fromEntries(guests.map((g) => [g.vmid, g.addresses?.[0]])) };
        },
      };
    }
    const both = { 200: "192.0.2.1", 201: "192.0.2.2" };

    it("are listed at once while a slow guest is asked again, and only once", async () => {
      const l = lab();
      expect(await l.search()).toEqual({ partial: false, found: both });
      l.later(ADDRESS_TTL_MS);
      l.slow.add(200).add(201);
      l.addresses.set(200, "192.0.2.9");
      expect(await l.search()).toEqual({ partial: true, found: both });
      expect(await l.search()).toEqual({ partial: true, found: both });
      expect(l.reads()).toBe(4); // asking again joined the reads under way
      l.letGo();
      expect(await l.search()).toEqual({ partial: false, found: { ...both, 200: "192.0.2.9" } });
      expect(l.reads()).toBe(4);
    });

    it("are not listed over the maximum age", async () => {
      const l = lab();
      await l.search();
      l.slow.add(200);
      l.later(ADDRESS_MAX_AGE_MS);
      expect(await l.search()).toEqual({ partial: true, found: { ...both, 200: undefined } });
      l.letGo();
      expect(await l.search()).toEqual({ partial: false, found: both });
    });

    it("do not keep a search from waiting for a new guest, which goes first", async () => {
      const l = lab();
      await l.search();
      l.later(ADDRESS_TTL_MS);
      l.slow.add(200).add(201); // would take both turns
      l.addresses.set(202, "192.0.2.3");
      expect(await l.search()).toEqual({ partial: true, found: { ...both, 202: "192.0.2.3" } });
      l.letGo();
    });

    it("go with a deleted guest, also when another one gets its id", async () => {
      const l = lab();
      await l.search();
      l.addresses.delete(200);
      expect((await l.search()).found).toEqual({ 201: "192.0.2.2" });
      l.addresses.set(200, "192.0.2.7");
      expect((await l.search()).found).toEqual({ ...both, 200: "192.0.2.7" });
    });

    it("are read again before the guests that did not answer last time", async () => {
      let t = 0;
      const order: string[] = [];
      const vm = (vmid: number) => ({ type: "qemu", vmid, node: "pve1", status: "running" });
      const a = host("a", (path) => {
        if (path === "cluster/resources") return [vm(300), vm(301), vm(302)];
        order.push(path.split("/")[3]!);
        if (path.includes("/300/")) throw new PveError(500, "QEMU guest agent is not running");
        return VM;
      });
      const find = createGuestFind({ hosts: [a], now: () => t });
      await find.read(true);
      t += ADDRESS_TTL_MS;
      await find.read(true);
      expect(order).toEqual(["300", "301", "302", "301", "302", "300"]);
    });

    it("count a silent agent's failure as an answer: the next search does not wait for it", async () => {
      let t = 0;
      let silent = false;
      const a = host("a", (path) => (silent && path.includes("/103/") ? never() : healthy(path)));
      const find = createGuestFind({ hosts: [a], now: () => t, addressWaitMs: 60_000 });
      await find.read(true);
      t += ADDRESS_TTL_MS;
      silent = true;
      const { guests, partial } = await find.read(true); // the 60 s would time this test out
      expect(partial).toBe(true);
      expect(guests.find((g) => g.vmid === 100)?.addresses).toEqual(["10.0.0.4", "fd00::2"]);
    });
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

  it("keeps the addresses of a cluster node's guests while the node is off", async () => {
    let t = 0;
    let off = false;
    const a = host("a", (path) => {
      if (off && path.startsWith("nodes/")) throw new PveError(595, "No route to host");
      return healthy(path);
    });
    const find = createGuestFind({ hosts: [a], now: () => t });
    const found = async () => (await find.read(true)).guests.find((g) => g.vmid === 101)?.addresses;
    expect(await found()).toEqual(["10.0.0.5"]);
    off = true;
    t += ADDRESS_TTL_MS;
    await found();
    // Back a moment later: neither forgotten, nor "no address" for the next five minutes.
    expect(await found()).toEqual(["10.0.0.5"]);
  });

  it("does not wait for a host the overview holds to be down", async () => {
    const b = host("b", never);
    const started = performance.now();
    const result = await createGuestFind({ hosts: [b], downSince: () => 1, hostWaitMs: 2000 }).read(true);
    expect(result).toEqual({ guests: [], unanswered: ["b"] });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
