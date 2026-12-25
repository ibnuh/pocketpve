import { describe, expect, it } from "vitest";
import { createReadCache } from "./readcache.ts";
import { PveError, withSharedReads, type Pve, type PveResult } from "./pve.ts";

/** A fetch whose answers the test releases by hand. */
function controlled() {
  const calls: string[] = [];
  const waiting: { key: string; resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const fetch = (key: string) =>
    new Promise<string>((resolve, reject) => {
      calls.push(key);
      waiting.push({ key, resolve, reject });
    });
  return { calls, waiting, fetch };
}

describe("createReadCache", () => {
  it("shares one fetch between concurrent reads of the same key", async () => {
    const c = controlled();
    const cache = createReadCache(c.fetch);
    const a = cache.get("x", 0);
    const b = cache.get("x", 0);
    const other = cache.get("y", 0);
    expect(c.calls).toEqual(["x", "y"]);
    c.waiting[0]!.resolve("X");
    c.waiting[1]!.resolve("Y");
    expect(await Promise.all([a, b, other])).toEqual(["X", "X", "Y"]);
  });

  it("reuses an answer only while it is young enough for the caller", async () => {
    let t = 1000;
    let n = 0;
    const cache = createReadCache(async (k) => `${k}${++n}`, { now: () => t });
    expect(await cache.get("r", 1500)).toBe("r1");
    t += 1000;
    expect(await cache.get("r", 1500)).toBe("r1");
    expect(await cache.get("r", 500)).toBe("r2"); // too old for this caller: read again
    t += 1400;
    expect(await cache.get("r", 1500)).toBe("r2");
    t += 200;
    expect(await cache.get("r", 1500)).toBe("r3");
    expect(await cache.get("r", 0)).toBe("r4"); // 0: never a cached answer
  });

  it("does not store a dedupe-only read unless a caller accepts a cached answer", async () => {
    let n = 0;
    const cache = createReadCache(async (k) => `${k}${++n}`);
    await cache.get("a", 0);
    expect(cache.size).toBe(0);
    expect(await cache.get("a", 5000)).toBe("a2");
    expect(cache.size).toBe(1);
  });

  it("stores the answer when a caller that accepts a cached answer joins a running dedupe-only read", async () => {
    const c = controlled();
    const cache = createReadCache(c.fetch);
    const a = cache.get("k", 0);
    const b = cache.get("k", 5000); // the alert checker joining a phone's passthrough read
    expect(c.calls).toEqual(["k"]);
    c.waiting[0]!.resolve("v");
    expect(await Promise.all([a, b])).toEqual(["v", "v"]);
    expect(cache.size).toBe(1);
    expect(await cache.get("k", 5000)).toBe("v"); // kept: no second fetch
    expect(c.calls).toEqual(["k"]);
  });

  it("never caches a failure", async () => {
    let fail = true;
    const cache = createReadCache(async () => {
      if (fail) throw new Error("down");
      return "up";
    });
    await expect(cache.get("k", 5000)).rejects.toThrow("down");
    fail = false;
    expect(await cache.get("k", 5000)).toBe("up");
  });

  it("is bounded by count (least recently used out) and by age", async () => {
    let t = 0;
    const cache = createReadCache(async (k) => k, { maxEntries: 2, ttlMs: 10_000, now: () => t });
    await cache.get("a", 60_000);
    await cache.get("b", 60_000);
    await cache.get("a", 60_000); // a is now the most recently used
    await cache.get("c", 60_000);
    expect(cache.size).toBe(2);
    let fetched = false;
    const probe = createReadCache(async (k) => ((fetched = true), k), { maxEntries: 2, ttlMs: 10_000, now: () => t });
    await probe.get("a", 60_000);
    t += 10_001; // past ttlMs: whatever the caller accepts, it is read again
    fetched = false;
    await probe.get("a", 60_000);
    expect(fetched).toBe(true);
    t += 10_001;
    await probe.get("b", 60_000); // storing b sweeps the expired a
    expect(probe.size).toBe(1);
  });

  it("forgets everything on invalidate, including reads still running", async () => {
    const c = controlled();
    const cache = createReadCache(c.fetch);
    const before = cache.get("r", 5000);
    cache.invalidate();
    const after = cache.get("r", 5000);
    expect(c.calls).toEqual(["r", "r"]); // the read after the write does not join the old one
    c.waiting[1]!.resolve("new");
    c.waiting[0]!.resolve("old"); // the stale answer comes back last
    expect(await before).toBe("old");
    expect(await after).toBe("new");
    expect(await cache.get("r", 5000)).toBe("new"); // the pre-write answer was never stored
  });
});

describe("withSharedReads", () => {
  function fakePve(): Pve & { calls: string[]; release: (path: string, data: unknown) => void } {
    const calls: string[] = [];
    const pending = new Map<string, ((r: PveResult) => void)[]>();
    const pve = {
      calls,
      release: (path: string, data: unknown) => {
        for (const resolve of pending.get(path) ?? []) resolve({ status: 200, data });
        pending.delete(path);
      },
      request: (method: string, path: string, options?: { timeoutMs?: number }) => {
        calls.push(`${method} ${path}${options?.timeoutMs ? ` t=${options.timeoutMs}` : ""}`);
        if (method !== "GET") return Promise.resolve({ status: 200, data: "UPID:x" });
        return new Promise<PveResult>((resolve) => pending.set(path, [...(pending.get(path) ?? []), resolve]));
      },
      websocket: () => {
        throw new Error("unused");
      },
      localNode: async () => "pve",
      close: async () => {},
    };
    return pve;
  }

  it("dedupes and caches only reads that ask for it", async () => {
    const pve = fakePve();
    const shared = withSharedReads(pve);
    const a = shared.request("GET", "cluster/resources", { maxAgeMs: 2000 });
    const b = shared.request("GET", "cluster/resources", { maxAgeMs: 0 });
    const plain = shared.request("GET", "cluster/resources"); // no maxAgeMs: its own request, as before
    expect(pve.calls).toEqual(["GET cluster/resources", "GET cluster/resources"]);
    pve.release("cluster/resources", [1]);
    expect((await a).data).toEqual([1]);
    expect(await b).toBe(await a);
    expect((await plain).data).toEqual([1]);
    expect((await shared.request("GET", "cluster/resources", { maxAgeMs: 2000 })).data).toEqual([1]);
    expect(pve.calls).toHaveLength(2);
  });

  it("starts the shared request without the caller's short timeout, and times out only that caller", async () => {
    const pve = fakePve();
    const shared = withSharedReads(pve);
    const quick = shared.request("GET", "nodes/pve/status", { maxAgeMs: 2000, timeoutMs: 20 });
    const patient = shared.request("GET", "nodes/pve/status", { maxAgeMs: 2000 });
    expect(pve.calls).toEqual(["GET nodes/pve/status"]); // no t=20: the checker joining it must not get a 504
    await expect(quick).rejects.toMatchObject({ status: 504 });
    expect(await quick.catch((e: unknown) => e instanceof PveError)).toBe(true);
    pve.release("nodes/pve/status", { cpu: 0.5 });
    expect((await patient).data).toEqual({ cpu: 0.5 });
  });

  it("drops the cache after a write", async () => {
    const pve = fakePve();
    const shared = withSharedReads(pve);
    const first = shared.request("GET", "cluster/resources", { maxAgeMs: 60_000 });
    pve.release("cluster/resources", ["before"]);
    await first;
    await shared.request("POST", "nodes/pve/qemu/100/status/start", { form: "" });
    const again = shared.request("GET", "cluster/resources", { maxAgeMs: 60_000 });
    pve.release("cluster/resources", ["after"]);
    expect((await again).data).toEqual(["after"]);
    expect(pve.calls.filter((c) => c.startsWith("GET"))).toHaveLength(2);
  });

  it("wraps only once and keeps the client's other methods", async () => {
    const pve = fakePve();
    const shared = withSharedReads(pve);
    expect(withSharedReads(shared)).toBe(shared);
    expect(await shared.localNode()).toBe("pve");
  });
});
