// Model-based property test for the read cache: random interleavings of reads, settling
// fetches, invalidations and clock steps.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createReadCache } from "./readcache.ts";

type Cmd =
  | { op: "get"; key: string; maxAgeMs: number }
  | { op: "settle"; pick: number; ok: boolean }
  | { op: "invalidate" }
  | { op: "tick"; ms: number };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("get" as const), key: fc.constantFrom("a", "a", "b"), maxAgeMs: fc.constantFrom(0, 1000, 60_000, 60_000) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("settle" as const), pick: fc.nat(), ok: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant({ op: "invalidate" as const }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 2000 }) }) },
);

const flush = () => new Promise<void>((r) => setImmediate(r));

describe("createReadCache (property)", () => {
  // readcache.ts: "`invalidate()` forgets everything, including fetches still running: they answer
  // their own callers but are not stored, and the next read starts afresh (a write must not be
  // followed by a pre-write read)". Also "Failures are never cached".
  it("never answers a read with a fetch that started before the last invalidate, nor with a failure that had already happened", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { maxLength: 30 }), async (cmds) => {
        let clock = 0;
        let epoch = 0;
        let seq = 0;
        /** Fetches not yet settled, with the epoch (invalidate count) they started in. */
        const pending: { id: number; epoch: number; resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
        const settledFailures = new Set<string>();
        const cache = createReadCache<string>(
          () =>
            new Promise<string>((resolve, reject) => {
              const id = ++seq;
              pending.push({ id, epoch, resolve: (v) => resolve(v), reject });
            }),
          { now: () => clock, ttlMs: 30_000 },
        );
        const results: Promise<void>[] = [];
        for (const c of cmds) {
          if (c.op === "tick") clock += c.ms;
          else if (c.op === "invalidate") {
            cache.invalidate();
            epoch++;
          } else if (c.op === "settle") {
            const f = pending.splice(c.pick % Math.max(1, pending.length), 1)[0];
            if (!f) continue;
            if (c.ok) f.resolve(`v${f.id}@${f.epoch}`);
            else {
              settledFailures.add(`e${f.id}`);
              f.reject(new Error(`e${f.id}`));
            }
            await flush();
          } else {
            const readEpoch = epoch;
            const failuresBefore = new Set(settledFailures);
            results.push(
              cache.get(c.key, c.maxAgeMs).then(
                (v) => {
                  const from = Number(v.split("@")[1]);
                  expect(from).toBeGreaterThanOrEqual(readEpoch);
                },
                (e: Error) => {
                  expect(failuresBefore.has(e.message)).toBe(false);
                },
              ),
            );
          }
        }
        for (const f of pending.splice(0)) f.resolve(`v${f.id}@${f.epoch}`);
        await Promise.all(results);
      }),
      { numRuns: 300 },
    );
  });
});
