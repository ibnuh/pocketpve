// Exhaustive model check of the approvals lifecycle (docs/invariants.md).
//
// Breadth-first search over every reachable abstract state of the real `Approvals` class with
// up to N = 3 requests from 2 tokens, a 1-minute timeout and a clock that moves in 30 s steps.
// Each state is reached by replaying its operation sequence on a fresh instance, so the code
// under test is the production class, not a model of it. The abstraction (per request: status,
// consumed, minutes left until expiry capped at 2 steps) is exact for this class within the
// bound: its methods branch on status, consumed, request equality and `expiresAt <= now`, and
// otherwise only on the per-token pending cap (10) and the KEEP_DONE trim (200), neither of
// which N <= 3 can reach (M6 covers the cap separately). The search runs to
// closure (no new state), so every invariant below holds on every sequence of any length within
// the bound.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Approvals, MAX_PENDING_PER_TOKEN, shownParams, type ApprovalStatus, type NewApproval, type StoredRequest } from "./approvals.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
// The committed run uses N = 2 (fast); MODEL_N=3 checks three requests.
const N = Number(process.env.MODEL_N) || 2;
const TOKEN = (slot: number) => (slot % 2 === 0 ? "A" : "B");
const STEP_MS = 30_000;

const requestOf = (slot: number): StoredRequest => ({ method: "POST", target: `/api/pve/nodes/pve/qemu/10${slot}/status/reboot`, body: "", hostId: "h" });
const newApproval = (slot: number, request = requestOf(slot)): NewApproval => ({
  tokenId: TOKEN(slot),
  tokenName: TOKEN(slot),
  hostId: "h",
  hostName: "h",
  action: "guest.reboot",
  summary: "reboot",
  paramKeys: [],
  params: [],
  method: request.method,
  path: request.target,
  request,
  timeoutMin: 1,
});

type Op =
  | { k: "create"; s: number }
  | { k: "claim"; s: number }
  | { k: "deny"; s: number }
  | { k: "consume"; s: number; match: boolean }
  | { k: "finish"; s: number; ok: boolean }
  | { k: "cancel"; token: string }
  | { k: "tick" }
  | { k: "sweep" };

const ALPHABET: Op[] = [
  ...Array.from({ length: N }, (_, s) => [
    { k: "create", s } as Op,
    { k: "claim", s } as Op,
    { k: "deny", s } as Op,
    { k: "consume", s, match: true } as Op,
    { k: "consume", s, match: false } as Op,
    { k: "finish", s, ok: true } as Op,
    { k: "finish", s, ok: false } as Op,
  ]).flat(),
  { k: "cancel", token: "A" },
  { k: "cancel", token: "B" },
  { k: "tick" },
  { k: "sweep" },
];

const ALLOWED: Record<ApprovalStatus, ApprovalStatus[]> = {
  pending: ["pending", "approved", "denied", "expired", "cancelled"],
  approved: ["approved", "executed", "failed"],
  executed: ["executed"],
  failed: ["failed"],
  denied: ["denied"],
  expired: ["expired"],
  cancelled: ["cancelled"],
};

interface World {
  ap: Approvals;
  ids: (string | null)[];
  clock: { t: number };
  /** Times consume() returned true, per slot. */
  consumedOk: number[];
  /** Whether create(slot) was attempted (a slot is created at most once). */
  created: boolean[];
  changes: Map<string, number>;
}

function fresh(): World {
  const clock = { t: 1_000_000 };
  const w: World = { ap: new Approvals(() => clock.t), ids: Array(N).fill(null), clock, consumedOk: Array(N).fill(0), created: Array(N).fill(false), changes: new Map() };
  w.ap.onChange((a) => w.changes.set(a.id, (w.changes.get(a.id) ?? 0) + 1));
  return w;
}

/** Applies one op; returns the statuses before and after for the transition check. */
function apply(w: World, op: Op): void {
  const id = "s" in op ? w.ids[op.s] : null;
  switch (op.k) {
    case "create": {
      if (w.created[op.s]) return;
      w.created[op.s] = true;
      const a = w.ap.create(newApproval(op.s));
      if (!("error" in a)) w.ids[op.s] = a.id;
      return;
    }
    case "claim":
      if (id) w.ap.claim(id);
      return;
    case "deny":
      if (id) w.ap.deny(id);
      return;
    case "consume":
      if (id) {
        const req = op.match ? requestOf(op.s) : { ...requestOf(op.s), body: '{"force":1}' };
        const before = w.ap.get(id);
        const wasOk = before?.status === "approved" && !before.consumed;
        const ok = w.ap.consume(id, req);
        if (ok) {
          w.consumedOk[op.s]!++;
          // M4: only the stored request, only once, only when approved.
          expect(op.match).toBe(true);
          expect(wasOk).toBe(true);
        }
      }
      return;
    case "finish":
      if (id) w.ap.finish(id, { status: op.ok ? 200 : 500 });
      return;
    case "cancel":
      w.ap.cancelToken(op.token);
      return;
    case "tick":
      w.clock.t += STEP_MS;
      return;
    case "sweep":
      w.ap.sweep();
      return;
  }
}

function snapshot(w: World) {
  return w.ids.map((id, s) => {
    if (!id) return { s, status: w.created[s] ? "refused" : "none" } as const;
    // Read without sweeping: the abstract state must not be changed by looking at it.
    const a = (w.ap as unknown as { items: Map<string, { status: ApprovalStatus; consumed: boolean; expiresAt: number; decidedAt: number | null }> }).items.get(id)!;
    const left = Math.max(0, Math.min(2, Math.ceil((a.expiresAt - w.clock.t) / STEP_MS)));
    return { s, status: a.status, consumed: a.consumed, left: a.status === "pending" ? left : -1, decided: a.decidedAt !== null };
  });
}
const keyOf = (w: World) => JSON.stringify(snapshot(w));

function replay(seq: Op[]): World {
  const w = fresh();
  for (const op of seq) apply(w, op);
  return w;
}

describe("what an approval shows", () => {
  it("never cuts a value: each one is whole, or a secret that is not shown at all", () => {
    const value = fc.oneof(fc.string(), fc.string({ minLength: 2001, maxLength: 5000 }));
    fc.assert(
      fc.property(fc.dictionary(fc.string(), value), (params) => {
        const shown = shownParams(params);
        expect(shown.map((p) => p.name)).toEqual(Object.keys(params));
        for (const p of shown) if (p.value !== null) expect(p.value).toBe(params[p.name]);
      }),
      { numRuns },
    );
  });

  it("hides another cluster's API token in target-endpoint and leaves the rest readable", () => {
    const token = "PVEAPIToken=root@pam!move=0f1e2d3c-secret";
    const shown = (endpoint: string) => shownParams({ "target-endpoint": endpoint })[0]!.value;
    expect(shown(`apitoken=${token},host=192.0.2.7,fingerprint=AA:BB`)).toBe("apitoken=(hidden),host=192.0.2.7,fingerprint=AA:BB");
    expect(shown(`host=192.0.2.7, ApiToken = ${token} ,port=8006`)).toBe("host=192.0.2.7, ApiToken = (hidden),port=8006");
    expect(shown(`host=192.0.2.7,APITOKEN=${token}`)).toBe("host=192.0.2.7,APITOKEN=(hidden)");
    // A Ceph storage's secret goes by another name.
    expect(shownParams({ keyring: "key = AQ==" })[0]!.value).toBeNull();
    // Elsewhere it is text the owner must read in full.
    expect(shownParams({ description: `apitoken=${token}` })[0]!.value).toBe(`apitoken=${token}`);
  });
});

describe("approvals lifecycle (exhaustive, N requests, 2 tokens)", () => {
  it("M1-M5b hold in every reachable state (BFS to closure)", () => {
    const seen = new Map<string, Op[]>();
    const start = fresh();
    seen.set(keyOf(start), []);
    let frontier: Op[][] = [[]];
    let transitions = 0;
    while (frontier.length) {
      const next: Op[][] = [];
      for (const seq of frontier) {
        for (const op of ALPHABET) {
          const w = replay(seq);
          const before = snapshot(w);
          const changesBefore = new Map(w.changes);
          apply(w, op);
          transitions++;
          const after = snapshot(w);
          for (let s = 0; s < N; s++) {
            const b = before[s]!;
            const a = after[s]!;
            if (b.status === "none" || b.status === "refused") continue;
            // M1: only the documented edges; terminal states never change.
            expect(ALLOWED[b.status as ApprovalStatus]).toContain(a.status);
            // M2: a consumed request never becomes unconsumed and is approved, executed or failed.
            if ("consumed" in b && b.consumed) expect("consumed" in a && a.consumed).toBe(true);
            if ("consumed" in a && a.consumed) expect(["approved", "executed", "failed"]).toContain(a.status);
            // M3: every status change is announced exactly once to the listeners.
            const id = w.ids[s]!;
            const announced = (w.changes.get(id) ?? 0) - (changesBefore.get(id) ?? 0);
            expect(announced).toBe(a.status === b.status ? 0 : 1);
            // M5: anything decided carries a decision time.
            if (a.status !== "pending") expect("decided" in a && a.decided).toBe(true);
            // M7: cancelling one token's requests leaves every other token's requests alone.
            if (op.k === "cancel" && TOKEN(s) !== op.token) expect(a.status).toBe(b.status);
            if (op.k === "cancel" && TOKEN(s) === op.token && b.status === "pending") expect(a.status).toBe("cancelled");
            // M5b: expiry only once the time is up, and a sweep leaves nothing overdue pending.
            const item = (w.ap as unknown as { items: Map<string, { status: ApprovalStatus; expiresAt: number }> }).items.get(id)!;
            if (b.status === "pending" && a.status === "expired") expect(item.expiresAt).toBeLessThanOrEqual(w.clock.t);
            if (op.k === "sweep" && a.status === "pending") expect(item.expiresAt).toBeGreaterThan(w.clock.t);
          }
          // M4 (in apply): consume() is true at most once per request.
          for (let s = 0; s < N; s++) expect(w.consumedOk[s]).toBeLessThanOrEqual(1);
          const k = keyOf(w);
          if (!seen.has(k)) {
            const path = [...seq, op];
            seen.set(k, path);
            next.push(path);
          }
        }
      }
      frontier = next;
    }
    // Closure reached; record the size so a change in the state space is visible.
    console.log(`approvals BFS: ${seen.size} states, ${transitions} transitions`);
    expect(seen.size).toBeGreaterThan(100);
    expect(transitions).toBeGreaterThan(seen.size);
  }, 60_000);

  it("M6: a token never has more than MAX_PENDING_PER_TOKEN pending requests (random sequences)", () => {
    const op = fc.oneof(
      fc.record({ k: fc.constant("create" as const), token: fc.constantFrom("A", "B") }),
      fc.record({ k: fc.constant("decide" as const), i: fc.nat(40), deny: fc.boolean() }),
      fc.record({ k: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 120_000 }) }),
    );
    fc.assert(
      fc.property(fc.array(op, { maxLength: 60 }), (ops) => {
        let t = 0;
        const ap = new Approvals(() => t);
        const ids: string[] = [];
        for (const o of ops) {
          if (o.k === "create") {
            const a = ap.create({ ...newApproval(0), tokenId: o.token, timeoutMin: 1 });
            if (!("error" in a)) ids.push(a.id);
          } else if (o.k === "decide") {
            const id = ids[o.i % Math.max(1, ids.length)];
            if (id) (o.deny ? ap.deny(id) : ap.claim(id));
          } else t += o.ms;
          expect(ap.pendingCount("A")).toBeLessThanOrEqual(MAX_PENDING_PER_TOKEN);
          expect(ap.pendingCount("B")).toBeLessThanOrEqual(MAX_PENDING_PER_TOKEN);
        }
      }),
      { numRuns },
    );
  });
});
