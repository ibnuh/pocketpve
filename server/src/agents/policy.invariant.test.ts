// Invariants of agent-token policy (docs/invariants.md).
import type { IncomingMessage } from "node:http";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { guardDecision } from "../pvepath.ts";
import { unavailable } from "../reboot.ts";
import { APPROVAL_KEYS, SCOPES, filterListing, guestTargets, isReadPath, needsApproval, pveForbidden, rowAllowed, scopeAllows, actionPolicy, type Scope } from "./policy.ts";
import { DEFAULT_APPROVAL } from "./policy.ts";
import { AgentStore, widens, type TokenSettings } from "./tokens.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

describe("guestTargets vs guardDecision", () => {
  /**
   * The two guards answer the same question ("which guests does this request change?") for
   * PROTECTED_VMIDS and for a token's guest limit. Wherever guardDecision refuses because of
   * guest X (refused with [X], allowed with an unrelated [Z]), a token limited to other guests
   * must be refused too: guestTargets has to be "unknown" or include X.
   */
  const covers = (method: string, segments: readonly string[], params: Record<string, string>, x: number) => {
    const t = guestTargets(method, segments, params);
    return t.kind === "unknown" || (t.kind === "guests" && t.vmids.includes(x));
  };
  const becauseOf = (method: string, segments: readonly string[], params: Record<string, string>, x: number) =>
    guardDecision({ method, segments: [...segments], body: params, readOnly: false, protectedVmids: [x] }) !== null &&
    guardDecision({ method, segments: [...segments], body: params, readOnly: false, protectedVmids: [999_999] }) === null;

  // A1, minimal counterexample 1: moving a disk into another guest.
  it("A1: a disk move into guest 102 from guest 101 is seen as touching 102 (was a counterexample)", () => {
    const segments = ["nodes", "pve", "qemu", "101", "move_disk"];
    const params = { disk: "scsi1", "target-vmid": "102" };
    expect(becauseOf("POST", segments, params, 102)).toBe(true); // guardDecision sees guest 102
    expect(guestTargets("POST", segments, params)).toEqual({ kind: "guests", vmids: [101, 102] }); // ...and so does guestTargets
    expect(covers("POST", segments, params, 102)).toBe(true);
  });

  // A1, minimal counterexample 2: attaching another guest's disk.
  it("A1: attaching guest 102's disk to guest 101 is seen as touching 102 (was a counterexample)", () => {
    const segments = ["nodes", "pve", "qemu", "101", "config"];
    const params = { scsi1: "local-lvm:vm-102-disk-0" };
    expect(becauseOf("PUT", segments, params, 102)).toBe(true);
    expect(covers("PUT", segments, params, 102)).toBe(true);
  });

  // A1, minimal counterexample 3 (found by the property below before disk keys were excluded).
  it("A1: creating guest 101 with guest 102's disk is seen as touching 102 (was a counterexample)", () => {
    const params = { vmid: "101", rootfs: "local-lvm:vm-102-disk-0" };
    expect(becauseOf("POST", ["nodes", "pve", "qemu"], params, 102)).toBe(true);
    expect(covers("POST", ["nodes", "pve", "qemu"], params, 102)).toBe(true);
  });

  it("A1: a disk imported from guest 102 in a later comma field is seen as touching 102", () => {
    const segments = ["nodes", "pve", "qemu", "101", "config"];
    const params = { scsi0: "local-lvm:0,import-from=local-lvm:vm-102-disk-0" };
    expect(becauseOf("PUT", segments, params, 102)).toBe(true);
    expect(covers("PUT", segments, params, 102)).toBe(true);
  });

  it("A1: a clone's newid must be inside the limit", () => {
    expect(guestTargets("POST", ["nodes", "pve", "qemu", "101", "clone"], { newid: "150" })).toEqual({ kind: "guests", vmids: [101, 150] });
  });

  it("A1: restoring guest 102's backup into guest 101 names guest 102", () => {
    const t = guestTargets("POST", ["nodes", "pve", "qemu"], { vmid: "101", archive: "local:backup/vzdump-qemu-102-2024_01_01-00_00_00.vma.zst", force: "1" });
    expect(t).toEqual({ kind: "guests", vmids: [101, 102] });
  });

  it("A1: restoring guest 102's container backup into guest 101 (ostemplate, restore=1) names guest 102", () => {
    const t = guestTargets("POST", ["nodes", "pve", "lxc"], { vmid: "101", ostemplate: "local:backup/vzdump-lxc-102-2024_01_01-00_00_00.tar.zst", restore: "1" });
    expect(t).toEqual({ kind: "guests", vmids: [101, 102] });
  });

  it("A1 (differential, guest paths and guest creation, disk keys included): guestTargets covers every guest guardDecision refuses for", () => {
    const segs = fc.constantFrom(
      ["nodes", "pve", "qemu", "101", "config"],
      ["nodes", "pve", "lxc", "101", "config"],
      ["nodes", "pve", "qemu", "101", "move_disk"],
      ["nodes", "pve", "lxc", "101", "move_volume"],
      ["nodes", "pve", "qemu", "101", "clone"],
      ["nodes", "pve", "qemu", "101", "status", "start"],
      ["nodes", "pve", "qemu"],
      ["nodes", "pve", "lxc"],
    );
    const params = fc.dictionary(
      fc.constantFrom("vmid", "newid", "target-vmid", "scsi0", "scsi1", "virtio2", "efidisk0", "mp0", "rootfs", "unused0", "disk", "storage"),
      fc.constantFrom(
        "101", "102", "101,102", "0102",
        "local-lvm:vm-102-disk-0", "local-lvm:vm-101-disk-1",
        "local-lvm:0,import-from=local-lvm:vm-102-disk-0", "local-lvm:vm-101-disk-0,size=8G,backup=1",
        "volume=local:102/vm-102-disk-0.raw,mp=/data", "local:backup/vzdump-qemu-102-x.vma.zst", "scsi1", "local-lvm",
      ),
      { maxKeys: 4 },
    );
    fc.assert(
      fc.property(fc.constantFrom("POST", "PUT"), segs, params, (method, segments, p) => {
        if (becauseOf(method, segments, p, 102)) expect(covers(method, segments, p, 102)).toBe(true);
      }),
      { numRuns },
    );
  });

  it("A1: a disk id that is not plain digits fails closed", () => {
    const t = guestTargets("POST", ["nodes", "pve", "qemu", "101", "move_disk"], { disk: "scsi1", "target-vmid": "0x66" });
    expect(t.kind === "unknown" || (t.kind === "guests" && t.vmids.some((id) => !Number.isFinite(id)))).toBe(true);
  });

  it("A1 (differential, routes outside nodes/<n>/(qemu|lxc)/<id>, disk keys excluded): guestTargets covers every guest guardDecision refuses for", () => {
    const segs = fc.constantFrom(
      ["nodes", "pve", "qemu"], ["nodes", "pve", "lxc"], ["nodes", "pve", "vzdump"],
      ["nodes", "pve", "storage", "local-lvm", "content", "local-lvm:vm-102-disk-0"],
      ["nodes", "pve", "storage", "local", "content", "local:backup", "vzdump-lxc-102-2024.tar.zst"],
    );
    const params = fc.dictionary(
      fc.constantFrom("vmid", "mode", "remove", "all", "pool", "exclude", "target"),
      fc.constantFrom("101", "102", "101,102", "local-lvm:vm-102-disk-0", "snapshot", "0", "1"),
      { maxKeys: 3 },
    );
    fc.assert(
      fc.property(fc.constantFrom("POST", "PUT", "DELETE"), segs, params, (method, segments, p) => {
        if (becauseOf(method, segments, p, 102)) expect(covers(method, segments, p, 102)).toBe(true);
      }),
      { numRuns },
    );
  });
});

describe("A1 end to end", () => {
  /** The full app with a mock Proxmox client; an admin token limited to guest 101 whose
   *  "config" actions do not wait for approval. Returns the writes Proxmox received. */
  async function run(method: string, path: string, body: unknown) {
    const config = loadConfig({
      PVE_URL: "https://pve.test:8006",
      PVE_TOKEN_ID: "root@pam!test",
      PVE_TOKEN_SECRET: "secret",
      APP_PASSWORD: "correct horse battery",
      SESSION_SECRET: "0123456789abcdef".repeat(3),
    });
    const writes: string[] = [];
    const pve: Pve = {
      request: async (m, p, o) => {
        if (m !== "GET") writes.push(`${m} ${p} [${o?.form ?? ""}]`);
        return { status: 200, data: m === "GET" ? [] : "UPID:pve:0:0:0:qmmove:101:root@pam!test:" };
      },
      websocket: () => {
        throw new Error("not used");
      },
      localNode: async () => "pve",
      close: async () => {},
    };
    const agentStore = AgentStore.memory();
    const made = await agentStore.create({
      name: "limited",
      scope: "admin",
      hosts: null,
      guests: { vmids: [101], tags: [] },
      ratePerMin: 600,
      approval: { ...DEFAULT_APPROVAL, config: false, start: false },
      approvalTimeoutMin: 15,
      expiresAt: null,
    });
    if ("error" in made) throw new Error(made.error);
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), invalidate: () => {} } }))),
      vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
      distDir: "/nonexistent",
      agentStore,
    });
    const res = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${made.secret}`, "content-type": "application/json" }, body: JSON.stringify(body) },
      { incoming: { url: path, headers: {}, socket: { remoteAddress: "10.0.0.9" } } as unknown as IncomingMessage },
    );
    return { status: res.status, writes };
  }

  it("A1: a token limited to guest 101 cannot move a disk into guest 102 (was a counterexample, end to end)", async () => {
    const r = await run("POST", "/api/pve/nodes/pve/qemu/101/move_disk", { disk: "scsi1", "target-vmid": 102, "target-disk": "scsi1" });
    expect(r.writes).toEqual([]);
    expect(r.status).toBe(403);
  });

  it("A1: the same token cannot attach guest 102's disk to guest 101 (end to end)", async () => {
    const r = await run("PUT", "/api/pve/nodes/pve/qemu/101/config", { scsi1: "local-lvm:vm-102-disk-0" });
    expect(r.writes).toEqual([]);
    expect(r.status).toBe(403);
  });

  it("A1: the same token may still change its own guest's disk (end to end)", async () => {
    const r = await run("PUT", "/api/pve/nodes/pve/qemu/101/config", { scsi1: "local-lvm:vm-101-disk-1" });
    expect(r.status).toBe(200);
    expect(r.writes.length).toBe(1);
  });
});

describe("pveForbidden", () => {
  it("A2: every console/shell/agent endpoint is forbidden, whatever the letter case", () => {
    const word = fc.constantFrom("termproxy", "vncproxy", "spiceproxy", "vncwebsocket", "vncshell", "spiceshell", "mtunnel", "mtunnelwebsocket", "monitor", "sendkey", "agent", "execute", "file-restore");
    fc.assert(
      fc.property(word, fc.constantFrom("qemu", "lxc"), fc.boolean(), (w, t, upper) => {
        const s = upper ? w.toUpperCase() : w;
        expect(pveForbidden(["nodes", "pve", t, "101", s])).not.toBeNull();
        expect(pveForbidden(["nodes", "pve", s])).not.toBeNull();
      }),
      { numRuns },
    );
  });

  // A3 (was a counterexample): the keyword match was on any segment, so a resource whose
  // user-chosen name is a keyword (a node called "monitor", a snapshot called "agent") was
  // unreachable for every token. Names are now skipped; endpoint positions are still checked.
  it("A3: a node named 'monitor' can still be read by an admin token", () => {
    expect(pveForbidden(["nodes", "monitor", "status"])).toBeNull();
  });

  const keyword = fc.constantFrom("termproxy", "vncproxy", "spiceproxy", "vncwebsocket", "vncshell", "spiceshell", "mtunnel", "mtunnelwebsocket", "monitor", "sendkey", "agent", "execute", "file-restore");
  it("A3: a node, storage, snapshot or volume named after a keyword is reachable", () => {
    fc.assert(
      fc.property(keyword, fc.constantFrom("qemu", "lxc"), (w, t) => {
        expect(pveForbidden(["nodes", w, "status"])).toBeNull();
        expect(pveForbidden(["nodes", w, t, "101", "status", "current"])).toBeNull();
        expect(pveForbidden(["nodes", "pve", "storage", w, "status"])).toBeNull();
        expect(pveForbidden(["nodes", "pve", "storage", "local", "content", `local:backup/${w}`])).toBeNull();
        expect(pveForbidden(["nodes", "pve", t, "101", "snapshot", w, "rollback"])).toBeNull();
        expect(pveForbidden(["storage", w])).toBeNull();
      }),
      { numRuns },
    );
  });

  it("A2 with A3: a keyword endpoint stays forbidden whatever the node, guest or storage is named", () => {
    fc.assert(
      fc.property(keyword, keyword, fc.constantFrom("qemu", "lxc"), fc.boolean(), (w, name, t, upper) => {
        const s = upper ? w.toUpperCase() : w;
        expect(pveForbidden(["nodes", name, s])).not.toBeNull();
        expect(pveForbidden(["nodes", name, t, "101", s])).not.toBeNull();
        expect(pveForbidden(["nodes", name, t, "101", s, "exec"])).not.toBeNull();
        expect(pveForbidden(["nodes", t, s])).not.toBeNull(); // a node named "qemu"
        expect(pveForbidden(["nodes", "pve", "storage", name, s, "list"])).not.toBeNull();
        expect(pveForbidden(["nodes", name, t, "101", "snapshot", name, s])).not.toBeNull();
      }),
      { numRuns },
    );
  });
});

describe("filterListing", () => {
  const row = fc.record({
    type: fc.constantFrom("qemu", "lxc", "storage", "node"),
    vmid: fc.oneof(fc.integer({ min: 100, max: 110 }), fc.constantFrom("101", "x", undefined)),
    tags: fc.option(fc.constantFrom("web", "db;web", "PROD"), { nil: undefined }),
    id: fc.option(fc.constantFrom("101", "105", "50", ""), { nil: undefined }),
  });
  const path = fc.constantFrom(["cluster", "resources"], ["nodes", "pve", "qemu"], ["nodes", "pve", "lxc"], ["nodes", "pve", "storage", "local", "content"], ["cluster", "tasks"], ["nodes", "pve", "tasks"], ["version"]);
  it("A4: the filtered listing is a sub-list of the input, in order, and filtering is idempotent", () => {
    fc.assert(
      fc.property(path, fc.array(row, { maxLength: 12 }), fc.subarray([100, 101, 102, 103, 104, 105]), (segments, data, allowedIds) => {
        const allowed = (id: number) => allowedIds.includes(id);
        const out = filterListing(segments, data, allowed) as unknown[];
        let j = 0;
        for (const r of out) {
          while (j < data.length && data[j] !== r) j++;
          expect(j).toBeLessThan(data.length);
          j++;
        }
        expect(filterListing(segments, out, allowed)).toEqual(out);
      }),
      { numRuns },
    );
  });
  it("A4b: no guest row of a guest outside the limit survives a guest listing", () => {
    fc.assert(
      fc.property(fc.constantFrom(["cluster", "resources"], ["nodes", "pve", "qemu"]), fc.array(row, { maxLength: 12 }), fc.subarray([100, 101, 102, 103]), (segments, data, allowedIds) => {
        const out = filterListing(segments, data, (id) => allowedIds.includes(id)) as typeof data;
        for (const r of out) if (r.type === "qemu" || r.type === "lxc" || segments[0] === "nodes") expect(allowedIds).toContain(Number(r.vmid));
      }),
      { numRuns },
    );
  });
});

describe("token settings lattice", () => {
  const settings: fc.Arbitrary<TokenSettings> = fc.record({
    name: fc.constant("t"),
    scope: fc.constantFrom(...SCOPES),
    hosts: fc.option(fc.subarray(["a", "b", "c"], { minLength: 1 }), { nil: null }),
    guests: fc.option(fc.record({ vmids: fc.subarray([100, 101, 102]), tags: fc.subarray(["web", "db"]) }), { nil: null }),
    ratePerMin: fc.integer({ min: 1, max: 4 }), // few values, so that requests land on both sides
    approval: fc.record(Object.fromEntries(APPROVAL_KEYS.map((k) => [k, fc.boolean()])) as Record<(typeof APPROVAL_KEYS)[number], fc.Arbitrary<boolean>>),
    approvalTimeoutMin: fc.integer({ min: 1, max: 1440 }),
    expiresAt: fc.option(fc.integer({ min: 1, max: 10 }), { nil: null }),
  });
  const FIELDS = ["scope", "hosts", "guests", "ratePerMin", "approval", "expiresAt"] as const;
  /** Whether a token with these settings may do this without the owner (the permission it grants). */
  const grants = (s: TokenSettings, req: { scope: Scope; host: string; vmid: number; tags: string; action: string; at: number; rate: number }) =>
    scopeAllows(s.scope, req.scope) &&
    (s.hosts === null || s.hosts.includes(req.host)) &&
    (s.guests === null || rowAllowed(s.guests, req.vmid, req.tags)) &&
    !needsApproval(s.approval, req.action) &&
    (s.expiresAt === null || req.at < s.expiresAt) &&
    req.rate <= s.ratePerMin;
  const request = fc.record({
    scope: fc.constantFrom(...SCOPES),
    host: fc.constantFrom("a", "b", "c"),
    vmid: fc.constantFrom(100, 101, 102, 103),
    tags: fc.constantFrom("", "web", "db", "WEB"),
    action: fc.constantFrom("guest.start", "guest.stop", "guest.reboot", "snapshot.create", "alert.ack", "node.network", "something.else"),
    at: fc.integer({ min: 0, max: 11 }),
    rate: fc.integer({ min: 1, max: 4 }),
  });
  it("A5: an update widens() calls empty grants nothing the old settings did not (no silent widening)", () => {
    fc.assert(
      // An update changes a few fields: two unrelated settings are almost never free of widening.
      fc.property(settings, settings, fc.subarray([...FIELDS], { maxLength: 3 }), fc.array(request, { minLength: 200, maxLength: 200 }), (prev, other, changed, reqs) => {
        const next: TokenSettings = { ...prev, ...Object.fromEntries(changed.map((k) => [k, other[k]])) };
        if (widens(prev, next).length) return;
        for (const req of reqs) if (grants(next, req)) expect(grants(prev, req)).toBe(true);
      }),
      { numRuns },
    );
  });
  it("A6: scopes form a total order (exhaustive over the 3 scopes)", () => {
    for (const a of SCOPES) for (const b of SCOPES) expect(scopeAllows(a, b) || scopeAllows(b, a)).toBe(true);
    for (const a of SCOPES) for (const b of SCOPES) for (const c of SCOPES) if (scopeAllows(a, b) && scopeAllows(b, c)) expect(scopeAllows(a, c)).toBe(true);
    for (const a of SCOPES) expect(scopeAllows(a, a)).toBe(true);
  });
  /** Action names as describePve and the alert routes build them: `<object>.<verb>`. */
  const dotted = fc.tuple(fc.constantFrom("guest", "node", "service", "snapshot", "pve", "x"), fc.string({ maxLength: 12 })).map(([a, b]) => `${a}.${b}`);
  it("A7: every action name of the form <object>.<verb> gets a known scope; unknown ones need admin and approval", () => {
    fc.assert(
      fc.property(dotted, (action) => {
        const p = actionPolicy(action);
        expect(SCOPES).toContain(p.scope);
        expect(APPROVAL_KEYS).toContain(p.key);
      }),
      { numRuns },
    );
    expect(actionPolicy("guest.no-such-thing")).toEqual({ scope: "admin", key: "config" });
    expect(needsApproval(DEFAULT_APPROVAL, "guest.no-such-thing")).toBe(true);
  });
  // A7b: ACTIONS is a plain object literal, so `ACTIONS[action] ?? ...` found Object.prototype
  // members. Shrunk inputs: "toString", "__proto__". Latent: no caller builds such a name
  // today, and the result still fails closed (scope undefined -> scopeAllows false).
  it("A7b: actionPolicy gives a known scope for any string, prototype names included (was a counterexample)", () => {
    expect(SCOPES).toContain(actionPolicy("__proto__").scope);
  });
  it("A8: every guest-config path a read token may GET is on the read list in any letter case", () => {
    fc.assert(
      fc.property(fc.constantFrom("qemu", "lxc"), fc.integer({ min: 100, max: 99999 }), fc.constantFrom("status/current", "config", "rrddata", "snapshot"), (t, id, rest) => {
        const segs = ["nodes", "pve", t, String(id), ...rest.split("/")];
        expect(isReadPath(segs)).toBe(true);
        expect(isReadPath(segs.map((s) => s.toUpperCase()))).toBe(true);
      }),
      { numRuns },
    );
  });
});
