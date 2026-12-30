// Property test for the demo's cached temperature history (commit 2432082 added the cache).
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { memoryStore } from "./db.ts";
import { DemoServer } from "./server.ts";

const TF = { hour: { step: 60, span: 3600 }, day: { step: 60, span: 86400 }, week: { step: 1800, span: 7 * 86400 }, month: { step: 7200, span: 31 * 86400 }, year: { step: 86400, span: 366 * 86400 } } as const;
type Tf = keyof typeof TF;
const HISTORY_DAYS = 23;

const step = fc.record({
  host: fc.constantFrom("home", "lab"),
  // Hour and day share a step, so they share buckets: weight them up.
  tf: fc.constantFrom<Tf>("hour", "day", "hour", "day", "week", "month", "year"),
  advanceMs: fc.oneof({ weight: 2, arbitrary: fc.constant(0) }, fc.integer({ min: 0, max: 90_000 }), fc.integer({ min: 0, max: 3 * 3600_000 })),
});

let clock = Date.UTC(2026, 10, 1);

describe("demo temperature history cache (property)", () => {
  // routes-core.ts: "build it once per host, timeframe and bucket". A cache keyed too coarsely
  // would hand one host's or timeframe's history to another, or keep an old bucket.
  it("answers each read with the requested host's and timeframe's history, current to the bucket", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 5 }), fc.integer({ min: 0, max: 3 * 86_400_000 }), async (steps, gap) => {
        // The cache is module-wide and the demo's clock only moves forward, so runs continue
        // from where the previous one stopped instead of going back in time.
        clock += gap;
        let now = clock;
        const server = new DemoServer({ store: memoryStore(), now: () => now, latency: () => 0, random: () => 0.5 });
        for (const s of steps) {
          now += s.advanceMs;
          clock = now;
          const res = await server.fetch(`/api/host/sensors/history?timeframe=${s.tf}`, { headers: { Accept: "application/json", "X-PocketPVE-Host": s.host } });
          const h = (await res.json()) as { step: number; series: { key: string; group: string }[]; rows: { time: number }[] };
          const { step: st, span } = TF[s.tf];
          const nowS = Math.floor(now / 1000);
          expect(h.step).toBe(st);
          expect(h.series.filter((x) => x.group === "drive")).toHaveLength(s.host === "lab" ? 2 : 1);
          // Built at most one bucket ago: its newest row is within two steps of now, never ahead.
          const last = h.rows.at(-1)!.time;
          expect(last).toBeLessThanOrEqual(nowS);
          expect(last).toBeGreaterThan(nowS - 2 * st);
          const first = Math.max(nowS - HISTORY_DAYS * 86400, nowS - span);
          expect(Math.abs(h.rows[0]!.time - first)).toBeLessThanOrEqual(2 * st);
        }
      }),
      { numRuns: 20 },
    );
  });
});
