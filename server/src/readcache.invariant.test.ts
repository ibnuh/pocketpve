// Invariants of the shared read cache (docs/invariants.md, rows C1-C4).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createReadCache } from "./readcache.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

/** A fetch whose answers the test resolves by hand; each answer records when its fetch started. */
function harness(opts: { maxEntries: number; ttlMs: number }) {
  let now = 0;
  let generation = 0;
  const pending: { key: string; resolve: (v: Value) => void; reject: (e: Error) => void; startedAt: number; gen: number }[] = [];
  type Value = { key: string; startedAt: number; gen: number };
  const cache = createReadCache<Value>(
    (key) =>
      new Promise<Value>((resolve, reject) => {
        pending.push({ key, resolve, reject, startedAt: now, gen: generation });
      }),
    { ...opts, now: () => now },
  );
  return {
    cache,
    pending,
    tick: (ms: number) => (now += ms),
    now: () => now,
    invalidate: () => {
      generation++;
      cache.invalidate();
    },
    generation: () => generation,
  };
}

type Op =
  | { t: "get"; key: string; age: number }
  | { t: "resolve"; i: number }
  | { t: "reject"; i: number }
  | { t: "tick"; ms: number }
  | { t: "invalidate" };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ t: fc.constant("get" as const), key: fc.constantFrom("a", "b", "c", "d"), age: fc.constantFrom(0, 10, 100, 1000) }),
  fc.record({ t: fc.constant("resolve" as const), i: fc.nat(5) }),
  fc.record({ t: fc.constant("reject" as const), i: fc.nat(5) }),
  fc.record({ t: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 400 }) }),
  fc.constant({ t: "invalidate" as const }),
);

describe("createReadCache", () => {
  it("C2-C3: answers are for the asked key, maxAge 0 is never served from the cache, nothing fetched before an invalidate reaches a later read, size <= maxEntries", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 40 }), async (ops) => {
        const h = harness({ maxEntries: 2, ttlMs: 300 });
        const checks: Promise<void>[] = [];
        for (const op of ops) {
          if (op.t === "tick") h.tick(op.ms);
          else if (op.t === "invalidate") h.invalidate();
          else if (op.t === "get") {
            const gen = h.generation();
            const before = h.pending.length;
            const p = h.cache.get(op.key, op.age);
            const fromCache = h.pending.length === before && !h.pending.some((x) => x.key === op.key);
            checks.push(
              p.then(
                (v) => {
                  expect(v.key).toBe(op.key);
                  // C3: an answer whose fetch began before an invalidate never reaches a read asked after it.
                  expect(v.gen).toBeGreaterThanOrEqual(gen);
                },
                () => {},
              ),
            );
            if (fromCache && op.age === 0) throw new Error("maxAge 0 must never be answered from the cache");
          } else {
            const f = h.pending.splice(op.i % Math.max(1, h.pending.length), 1)[0];
            if (f) {
              if (op.t === "resolve") f.resolve({ key: f.key, startedAt: f.startedAt, gen: f.gen });
              else f.reject(new Error("boom"));
              await Promise.resolve();
              await Promise.resolve();
            }
          }
          expect(h.cache.size).toBeLessThanOrEqual(2); // C2
        }
        for (const f of h.pending.splice(0)) f.resolve({ key: f.key, startedAt: f.startedAt, gen: f.gen });
        await Promise.all(checks);
      }),
      { numRuns },
    );
  });

  it("C1 (exact age): a value served from the cache was stored at most min(maxAge, ttl) ms earlier", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 0, max: 2000 }), async (ttl, maxAge, wait) => {
        let now = 0;
        let n = 0;
        const cache = createReadCache(async () => ({ at: now, n: n++ }), { ttlMs: ttl, now: () => now });
        const first = await cache.get("k", maxAge);
        now += wait;
        const second = await cache.get("k", maxAge);
        if (second.n === first.n) expect(now - first.at).toBeLessThanOrEqual(Math.min(maxAge, ttl));
        else expect(wait).toBeGreaterThan(Math.min(maxAge, ttl));
      }),
      { numRuns },
    );
  });

  // C4: freshness is not monotone across callers. A maxAge 0 read fetches a new answer without
  // storing it, so a later read that accepts an age gets the older stored answer back.
  // Reachable: the passthrough reads node status with maxAge 0 and the overview reads it with
  // SHARED_MAX_AGE_MS. Staleness stays bounded by the TTL (C1). Minimal sequence below.
  it.fails("C4: no read returns an answer older than one already returned for the same key (COUNTEREXAMPLE)", async () => {
    let now = 0;
    let n = 0;
    const cache = createReadCache(async () => n++, { ttlMs: 30_000, now: () => now });
    expect(await cache.get("k", 1000)).toBe(0); // stored
    now += 10;
    expect(await cache.get("k", 0)).toBe(1); // fresh, not stored
    now += 10;
    expect(await cache.get("k", 1000)).toBeGreaterThanOrEqual(1); // fails: 0 comes back
  });
});
