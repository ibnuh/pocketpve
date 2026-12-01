// Invariants of the alert engine (docs/invariants.md, rows E1-E7).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyAction, evaluate, formatSize, needsAttention, type AlertAction } from "./engine.ts";
import { DEFAULT_SETTINGS, emptyState, type EngineState, type Snapshot, type StorageInfo, type TempReading } from "./types.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const T0 = 1_800_000_000_000;

const storage = (name: string, pct: number, status = "available"): StorageInfo => ({ node: "pve", storage: name, status, disk: pct * 1e9, maxdisk: 100e9 });
const snap = (now: number, storages: StorageInfo[], temps: TempReading[] | null = null, ok = true): Snapshot =>
  ok ? { now, pve: { ok: true, guests: [], storages, tasks: null, disks: null }, temps } : { now, pve: { ok: false, error: "down" }, temps: null };

type Step =
  | { k: "check"; dt: number; pcts: [number, number]; inactive: boolean; temp: number; down: boolean }
  | { k: "act"; which: number; action: AlertAction };
const pct = fc.oneof(fc.constantFrom(0, 50, 87.9, 88, 89.9, 90, 91, 92.9, 93, 94.9, 95, 96, 100), fc.double({ min: 0, max: 100, noNaN: true }));
const action: fc.Arbitrary<AlertAction> = fc.oneof(
  fc.constantFrom<AlertAction>({ type: "ack" }, { type: "unack" }, { type: "unsnooze" }, { type: "dismiss" }),
  fc.constantFrom("1h", "8h", "1d", "1w").map((duration) => ({ type: "snooze", duration }) as AlertAction),
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ k: fc.constant("check" as const), dt: fc.integer({ min: 1, max: 8 * 3600_000 }), pcts: fc.tuple(pct, pct), inactive: fc.boolean(), temp: fc.double({ min: 30, max: 110, noNaN: true }), down: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("act" as const), which: fc.nat(20), action }) },
);

function run(steps: Step[], onState: (s: EngineState, now: number) => void) {
  let s = emptyState();
  let now = T0;
  for (const st of steps) {
    if (st.k === "check") {
      now += st.dt;
      const temps: TempReading[] = [{ chip: "coretemp-isa-0000", label: "Package id 0", temp: st.temp, high: 80, crit: 100 } as TempReading];
      const storages = [storage("local", st.pcts[0]), storage("tank", st.pcts[1], st.inactive ? "unknown" : "available")];
      s = evaluate(s, snap(now, storages, temps, !st.down || st.dt % 7 !== 0), DEFAULT_SETTINGS, "h").state;
    } else {
      const a = s.alerts[st.which % Math.max(1, s.alerts.length)];
      if (a) {
        const r = applyAction(s, a.id, st.action, now);
        if ("state" in r) s = r.state;
      }
    }
    onState(s, now);
  }
}

describe("alert engine", () => {
  it("E1-E4: one open alert per key, unique ids, acknowledged and snoozed never both, a resolved alert stays resolved", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const resolved = new Map<string, number>();
        run(steps, (s, now) => {
          const open = s.alerts.filter((a) => a.resolvedAt === null).map((a) => a.key);
          expect(new Set(open).size).toBe(open.length); // E1
          const ids = s.alerts.map((a) => a.id);
          expect(new Set(ids).size).toBe(ids.length); // E2
          for (const a of s.alerts) {
            expect(a.ackedAt != null && a.snoozedUntil != null).toBe(false); // E3
            if (resolved.has(a.id)) expect(a.resolvedAt).toBe(resolved.get(a.id)); // E4
            if (a.resolvedAt !== null) resolved.set(a.id, a.resolvedAt);
            if (needsAttention(a, now)) expect(a.resolvedAt).toBeNull();
          }
        });
      }),
      { numRuns },
    );
  });

  // E2b: ids are `key@now`, so an alert that opens, clears and reopens with the same `now`
  // repeats an id (applyAction then finds the old one). Shrunk: 96 %, 0 %, 0 %, 96 % at one
  // `now`. Info: the checker runs once a minute on Date.now(), so `now` never repeats in practice.
  it.fails("E2b: alert ids stay unique when checks share a timestamp (COUNTEREXAMPLE)", () => {
    let s = emptyState();
    for (const p of [96, 0, 0, 96]) s = evaluate(s, snap(T0, [storage("local", p)]), DEFAULT_SETTINGS, "h").state;
    const ids = s.alerts.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("E5: from a state with no open critical storage alert, a fuller storage never gets a milder severity", () => {
    // Severity of the condition as raised this check. An alert that is clearing (clearStreak > 0)
    // keeps its old severity for CLEAR_CHECKS checks by design, so it counts as "not raised".
    const rank = (s: EngineState) => {
      const a = s.alerts.find((x) => x.key === "storage:pve/local" && x.resolvedAt === null && !x.clearStreak);
      return a ? (a.severity === "critical" ? 2 : 1) : 0;
    };
    fc.assert(
      fc.property(fc.array(pct, { maxLength: 4 }), pct, pct, (history, p, q) => {
        let s = emptyState();
        let now = T0;
        for (const h of history) s = evaluate(s, snap((now += 60_000), [storage("local", h)]), DEFAULT_SETTINGS, "h").state;
        // Precondition (see E5b): no open critical alert for this storage.
        fc.pre(!s.alerts.some((x) => x.key === "storage:pve/local" && x.resolvedAt === null && x.severity === "critical"));
        const [lo, hi] = p <= q ? [p, q] : [q, p];
        const a = evaluate(s, snap(now + 60_000, [storage("local", lo)]), DEFAULT_SETTINGS, "h").state;
        const b = evaluate(s, snap(now + 60_000, [storage("local", hi)]), DEFAULT_SETTINGS, "h").state;
        expect(rank(b)).toBeGreaterThanOrEqual(rank(a));
      }),
      { numRuns },
    );
  });

  // E5b: after a critical alert, a fill in the hold band (warn-2 .. warn) keeps it critical,
  // while a higher fill (warn .. crit-2) downgrades it to warning. Shrunk: 96% then 88% vs 92.9%.
  // Reachable from real PVE data; the alert text says "critical" for a storage that is less
  // full than one already shown as "warning".
  it("E5b: after 96%, a storage at 88% is not shown more severe than one at 92.9% (was a counterexample)", () => {
    const s = evaluate(emptyState(), snap(T0, [storage("local", 96)]), DEFAULT_SETTINGS, "h").state;
    const sev = (p: number) => evaluate(s, snap(T0 + 60_000, [storage("local", p)]), DEFAULT_SETTINGS, "h").state.alerts.find((x) => x.resolvedAt === null)?.severity;
    expect(sev(92.9)).toBe("warning");
    expect(sev(88)).toBe("warning"); // held open, dropped to warning
  });

  it("E6: an open critical storage alert stays critical while the fill stays within the hysteresis band", () => {
    const { critPct } = DEFAULT_SETTINGS.storage;
    fc.assert(
      fc.property(fc.double({ min: critPct - 2, max: 100, noNaN: true }), (p) => {
        const s1 = evaluate(emptyState(), snap(T0, [storage("local", critPct + 1)]), DEFAULT_SETTINGS, "h").state;
        const s2 = evaluate(s1, snap(T0 + 60_000, [storage("local", p)]), DEFAULT_SETTINGS, "h").state;
        const a = s2.alerts.find((x) => x.key === "storage:pve/local" && x.resolvedAt === null);
        expect(a?.severity).toBe("critical");
      }),
      { numRuns },
    );
  });

  it("E7: formatSize never prints a number of 1024 or more next to a unit below PiB", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 2 ** 49, noNaN: true }).filter((b) => b < 1023.5 * 1024 ** 4), (b) => {
        const [n, unit] = formatSize(b).split(" ");
        if (unit !== "PiB") expect(Number(n)).toBeLessThan(1024);
      }),
      { numRuns },
    );
  });
  // E7b: without formatBytes' unit bump, a value just under a unit rounds up to 1024 of the
  // smaller unit. Shrunk: 1048575 B -> "1024 KiB" (cosmetic; shown in forecast alert texts).
  it("E7b: formatSize(1048575) stays below 1024 of its unit (was a counterexample)", () => {
    expect(formatSize(1_048_575)).not.toBe("1024 KiB");
  });
});
