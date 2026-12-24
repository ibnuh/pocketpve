// Invariants of agent token storage and settings (docs/invariants.md, rows T1-T6).
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { APPROVAL_KEYS, SCOPES } from "./policy.ts";
import { AgentStore, emptyAgentsData, normalizeAgentsData, parseSettings, tokenStatus, type AgentToken, type AgentsData, type TokenSettings } from "./tokens.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const NOW = 1_800_000_000_000;
const HOSTS = ["a", "b", "c"];

const approvalArb = fc.record(Object.fromEntries(APPROVAL_KEYS.map((k) => [k, fc.boolean()])) as Record<(typeof APPROVAL_KEYS)[number], fc.Arbitrary<boolean>>);
const settingsInput = fc.record({
  name: fc.stringMatching(/^[A-Za-z0-9 _-]{1,40}$/).filter((s) => s.trim().length > 0),
  scope: fc.constantFrom(...SCOPES),
  hosts: fc.option(fc.subarray(HOSTS, { minLength: 1 }), { nil: null }),
  guests: fc.option(
    fc.record({ vmids: fc.uniqueArray(fc.integer({ min: 100, max: 999_999_999 }), { maxLength: 5 }), tags: fc.uniqueArray(fc.stringMatching(/^[a-z0-9_.+-]{1,10}$/), { maxLength: 3 }) })
      .filter((g) => g.vmids.length + g.tags.length > 0),
    { nil: null },
  ),
  ratePerMin: fc.integer({ min: 1, max: 600 }),
  approval: approvalArb,
  approvalTimeoutMin: fc.integer({ min: 1, max: 1440 }),
  expiresAt: fc.option(fc.integer({ min: NOW + 1, max: NOW + 365 * 86_400_000 }), { nil: null }),
});

const tokenArb: fc.Arbitrary<AgentToken> = fc
  .tuple(settingsInput, fc.stringMatching(/^[A-Za-z0-9_-]{12}$/), fc.stringMatching(/^[A-Za-z0-9_-]{43}$/), fc.option(fc.integer({ min: 0, max: NOW }), { nil: null }), fc.option(fc.integer({ min: 0, max: NOW }), { nil: null }))
  .map(([s, id, hash, revokedAt, lastUsedAt]) => ({
    id,
    hash,
    prefix: "ppa_abcd",
    ...(s as TokenSettings),
    createdAt: NOW - 1000,
    revokedAt,
    lastUsedAt,
    lastIp: lastUsedAt === null ? null : "10.0.0.1",
  }));
const dataArb: fc.Arbitrary<AgentsData> = fc
  .tuple(fc.stringMatching(/^[A-Za-z0-9_-]{43}$/), fc.uniqueArray(tokenArb, { maxLength: 6, selector: (t) => t.id }))
  .map(([pepper, tokens]) => ({ version: 1, pepper, tokens }));

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("agents.json", () => {
  it("T1: normalize(JSON round trip of valid data) is the identity, and normalize is idempotent", () => {
    fc.assert(
      fc.property(dataArb, (data) => {
        const once = normalizeAgentsData(JSON.parse(JSON.stringify(data)), "agents.json");
        expect(once).toEqual(data);
        expect(normalizeAgentsData(JSON.parse(JSON.stringify(once)), "agents.json")).toEqual(once);
      }),
      { numRuns },
    );
  });

  it("T2: save() then open() gives the same data back; no temp file is left behind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pp-inv-agents-"));
    dirs.push(dir);
    await fc.assert(
      fc.asyncProperty(dataArb, async (data) => {
        const store = await AgentStore.open(dir);
        store.data = data;
        await Promise.all([store.save(), store.save(), store.save()]);
        const back = await AgentStore.open(dir);
        expect(back.data).toEqual(data);
        expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      }),
      { numRuns: process.env.FC_RUNS ? numRuns : 30 },
    );
  });

  it("T3: a token created by the store verifies; after revoke it never does again", async () => {
    await fc.assert(
      fc.asyncProperty(settingsInput, async (input) => {
        const store = AgentStore.memory(emptyAgentsData());
        const parsed = parseSettings(input, null, HOSTS, NOW);
        if (!("settings" in parsed)) throw new Error(JSON.stringify(parsed.errors));
        const made = await store.create(parsed.settings, NOW);
        if ("error" in made) throw new Error(made.error);
        expect(store.verify(made.secret, NOW)?.id).toBe(made.token.id);
        await store.revoke(made.token.id, NOW);
        expect(store.verify(made.secret, NOW)).toBeNull();
        expect(store.live(made.token.id, NOW)).toBeNull();
      }),
      { numRuns: process.env.FC_RUNS ? numRuns : 50 },
    );
  });

  // T4: normalizeAgentsData does not enforce what parseSettings does. Shrunk input: two tokens
  // with the same id. revoke(id) then revokes the first and leaves the second live.
  // Reachable only by hand-editing agents.json (the store mints random 9-byte ids).
  it("T4: after revoke(id), no token with that id is live (was a counterexample, hand-edited file)", async () => {
    const t = (hash: string) => ({ id: "dup", name: "x", hash, scope: "read", createdAt: 1 });
    const store = AgentStore.memory(normalizeAgentsData({ version: 1, pepper: "p".repeat(43), tokens: [t("h1"), t("h2")] }, "agents.json"));
    await store.revoke("dup", NOW);
    for (const tok of store.list()) expect(tokenStatus(tok, NOW)).toBe("revoked");
  });
  it("T4b: a loaded token's rate limit is within parseSettings' 1..600 (was a counterexample, hand-edited file)", () => {
    const data = normalizeAgentsData({ version: 1, pepper: "p".repeat(43), tokens: [{ id: "i", name: "x", hash: "h", scope: "read", createdAt: 1, ratePerMin: 1e9 }] }, "agents.json");
    expect(data.tokens[0]!.ratePerMin).toBeLessThanOrEqual(600);
  });
});

describe("parseSettings", () => {
  it("T5: accepted settings are within their documented bounds, and parsing them again changes nothing", () => {
    fc.assert(
      fc.property(settingsInput, (input) => {
        const r = parseSettings(input, null, HOSTS, NOW);
        if (!("settings" in r)) throw new Error(JSON.stringify(r.errors));
        const s = r.settings;
        expect(s.ratePerMin).toBeGreaterThanOrEqual(1);
        expect(s.ratePerMin).toBeLessThanOrEqual(600);
        expect(s.approvalTimeoutMin).toBeGreaterThanOrEqual(1);
        expect(s.approvalTimeoutMin).toBeLessThanOrEqual(1440);
        if (s.hosts) for (const h of s.hosts) expect(HOSTS).toContain(h);
        if (s.guests) for (const t of s.guests.tags) expect(t).toBe(t.toLowerCase());
        const again = parseSettings(s, null, HOSTS, NOW);
        expect(again).toEqual({ settings: s });
        // An empty update keeps everything.
        expect(parseSettings({}, s, HOSTS, NOW)).toEqual({ settings: s });
      }),
      { numRuns },
    );
  });
  it("T6: any garbage body is either refused with errors or yields in-bounds settings (never throws)", () => {
    fc.assert(
      fc.property(fc.anything(), fc.dictionary(fc.constantFrom("name", "scope", "hosts", "guests", "ratePerMin", "approval", "approvalTimeoutMin", "expiresAt"), fc.anything()), (a, b) => {
        for (const input of [a, b]) {
          const r = parseSettings(input, null, HOSTS, NOW);
          if ("settings" in r) {
            expect(Number.isInteger(r.settings.ratePerMin) && r.settings.ratePerMin >= 1 && r.settings.ratePerMin <= 600).toBe(true);
            expect(SCOPES).toContain(r.settings.scope);
            for (const k of APPROVAL_KEYS) expect(typeof r.settings.approval[k]).toBe("boolean");
          }
        }
      }),
      { numRuns },
    );
  });
});

describe("a damaged agents.json", () => {
  const token = { id: "a", name: "bot", hash: "h", scope: "admin", createdAt: 1, hosts: null, guests: null, expiresAt: null, revokedAt: null };
  const load = (over: object) => normalizeAgentsData({ version: 1, pepper: "p".repeat(43), tokens: [{ ...token, ...over }] }, "agents.json");
  it("stops the server instead of dropping a limit, an expiry or a revocation", () => {
    expect(load({}).tokens).toHaveLength(1);
    for (const over of [{ hosts: "pve1" }, { guests: [105] }, { guests: "105" }, { expiresAt: "2026-01-01" }, { revokedAt: "2026-01-01" }, { revokedAt: true }])
      expect(() => load(over), JSON.stringify(over)).toThrow(/damaged/);
  });
});
