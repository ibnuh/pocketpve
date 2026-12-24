// Invariants of the PVE passthrough helpers (docs/invariants.md).
// FC_RUNS sets the fast-check run count (exploration ran with FC_RUNS=2000).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalQuery, encodePvePath, guardDecision, mergeParams, parsePvePath, toForm, volumeOwners } from "./pvepath.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
// The browser's path builders, loaded at run time so `tsc -p server` does not check web code.
const WEB_STORAGE = "../../web/src/lib/storage-queries.ts";
const WEB_API = "../../web/src/lib/api.ts";
const { volumePath, volumePathBlock } = (await import(/* @vite-ignore */ WEB_STORAGE)) as {
  volumePath: (node: string, storage: string, volid: string) => string;
  volumePathBlock: (volid: string) => string | undefined;
};
const { pvePath } = (await import(/* @vite-ignore */ WEB_API)) as { pvePath: (...s: (string | number)[]) => string };
const BASE = "https://pve.test:8006/api2/json/";

/** Raw path strings built from pieces that matter for traversal: dots, slashes, escapes. */
const rawPiece = fc.constantFrom(
  "nodes", "pve", "storage", "local", "content", "qemu", "103", "status", "..", ".", "%2e", "%2E%2e", "%2f", "%5c", "%252e", "%00",
  "a b", "%20", "?", "#", "%3f", "%23", "~", "@", "!", ":", "%", "%zz", "\\", "Debian (1).iso", "",
);
const rawPath = fc.oneof(
  fc.array(rawPiece, { minLength: 1, maxLength: 8 }).map((xs) => xs.join("/")),
  fc.array(rawPiece, { minLength: 0, maxLength: 3 }).map((xs) => ["nodes", "pve", "storage", "local", "content", ...xs].join("/")),
  fc.string({ maxLength: 40 }),
);

describe("parsePvePath / encodePvePath", () => {
  it("P1: an accepted path never holds an empty, dot, slash, backslash or control segment", () => {
    fc.assert(
      fc.property(rawPath, (raw) => {
        const segs = parsePvePath(raw);
        if (segs === null) return;
        for (const s of segs) {
          expect(s).not.toBe("");
          expect(s === "." || s === "..").toBe(false);
          expect(/[/\\\u0000-\u001f\u007f]/.test(s)).toBe(false);
        }
      }),
      { numRuns },
    );
  });

  it("P2: parse(encode(segments)) is the identity on accepted segments", () => {
    fc.assert(
      fc.property(rawPath, (raw) => {
        const segs = parsePvePath(raw);
        if (segs === null) return;
        expect(parsePvePath(encodePvePath(segs))).toEqual(segs);
      }),
      { numRuns },
    );
  });

  it("P3: the upstream URL keeps the origin and /api2/json/ prefix, one path segment per segment, no query or fragment", () => {
    fc.assert(
      fc.property(rawPath, (raw) => {
        const segs = parsePvePath(raw);
        if (segs === null) return;
        const url = new URL(BASE + encodePvePath(segs));
        expect(url.origin).toBe("https://pve.test:8006");
        expect(url.search).toBe("");
        expect(url.hash).toBe("");
        expect(url.pathname.startsWith("/api2/json/")).toBe(true);
        const after = url.pathname.slice("/api2/json/".length).split("/").map(decodeURIComponent);
        expect(after).toEqual(segs);
      }),
      { numRuns },
    );
  });
});

describe("browser path builders vs parsePvePath", () => {
  // PVE node and storage names: letters, digits, ".", "_", "-" (never "." or ".." alone).
  const name = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/).filter((n) => n !== "." && n !== "..");
  it("P9: the server accepts a volume path exactly when the browser says it can send it, and sees the same volume id", () => {
    const volid = fc.oneof(
      fc.tuple(name, fc.constantFrom("iso", "backup", "vztmpl", "snippets", ""), fc.string({ unit: "grapheme", minLength: 1, maxLength: 20 })).map(([s, d, f]) => `${s}:${d ? `${d}/` : ""}${f}`),
      fc.string({ maxLength: 30 }).filter((v) => v.split("/").some(Boolean)),
    );
    fc.assert(
      fc.property(name, name, volid, (node, storage, v) => {
        const segs = parsePvePath(volumePath(node, storage, v));
        if (volumePathBlock(v) === undefined) {
          expect(segs).not.toBeNull();
          expect(segs!.slice(5).join("/")).toBe(v.split("/").filter(Boolean).join("/"));
        } else expect(segs).toBeNull();
      }),
      { numRuns },
    );
  });
  it("P10: pvePath of PVE-shaped segments (ids, UPIDs, storage names) round trips through parsePvePath", () => {
    const seg = fc.oneof(name, fc.integer({ min: 100, max: 999999 }).map(String), fc.constant("UPID:pve:0000ABCD:0000ABCD:65000000:vzdump:112:root@pam!tok:"));
    fc.assert(
      fc.property(fc.array(seg, { minLength: 1, maxLength: 7 }), (segs) => {
        expect(parsePvePath(pvePath(...segs))).toEqual(segs);
      }),
      { numRuns },
    );
  });
});

describe("toForm / mergeParams", () => {
  const key = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/);
  const value = fc.oneof(fc.string({ maxLength: 12 }).filter((s) => !s.includes("\0")), fc.integer(), fc.boolean());
  it("P4: mergeParams(toForm(body), '') gives back every non-null field as PVE will read it", () => {
    fc.assert(
      fc.property(fc.dictionary(key, fc.option(value, { nil: null })), (body) => {
        const params = mergeParams(toForm(body), "");
        expect(typeof params).toBe("object");
        const expected: Record<string, string> = {};
        for (const [k, v] of Object.entries(body)) if (v !== null) expected[k] = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
        expect({ ...(params as Record<string, string>) }).toEqual(expected);
      }),
      { numRuns },
    );
  });
  it("P5: a name in both the body and the query string is always refused", () => {
    fc.assert(
      fc.property(key, fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }), (k, a, b) => {
        const q = new URLSearchParams({ [k]: b }).toString();
        expect(typeof mergeParams(toForm({ [k]: a }), q)).toBe("string");
      }),
      { numRuns },
    );
  });
});

/** Requests drawn from the guarded route families. */
const vmid = fc.constantFrom("100", "101", "103", "0103", "104", "abc");
const vmidNum = fc.constantFrom(100, 101, 103, 104, 105);
const segmentsArb: fc.Arbitrary<string[]> = fc.oneof(
  fc.tuple(fc.constantFrom("qemu", "lxc"), vmid, fc.constantFrom([], ["status", "stop"], ["clone"], ["config"], ["snapshot"], ["move_disk"], ["termproxy"]))
    .map(([t, id, rest]) => ["nodes", "pve", t, id, ...rest]),
  fc.constantFrom(
    ["nodes", "pve", "qemu"], ["nodes", "pve", "lxc"], ["nodes", "pve", "stopall"], ["nodes", "pve", "vzdump"], ["cluster", "backup"],
    ["cluster", "backup", "job1"], ["nodes", "pve", "storage", "local", "content", "local:backup", "vzdump-qemu-103-2024.vma.zst"],
    ["nodes", "pve", "storage", "local-lvm", "content", "local-lvm:vm-103-disk-0"], ["nodes", "pve", "storage", "local", "prunebackups"],
    ["cluster", "ha", "resources"], ["cluster", "ha", "resources", "vm:103"], ["cluster", "ha", "rules", "r1"], ["cluster", "replication"],
    ["cluster", "replication", "103-0"], ["nodes", "pve", "replication", "104-0"], ["cluster", "bulk-action", "guest", "shutdown"], ["nodes", "pve", "network"],
    ["access", "users"], ["nodes", "pve", "execute"],
  ).map((xs) => [...xs]),
);
const paramsArb = fc.dictionary(
  fc.constantFrom("vmid", "newid", "target-vmid", "vms", "all", "exclude", "mode", "remove", "prune-backups", "pool", "scsi0", "rootfs", "target", "protected", "sid", "resources", "id", "delete"),
  fc.constantFrom("0", "1", "103", "104", "103,104", "snapshot", "stop", "local-lvm:vm-103-disk-0", "local-lvm:vm-104-disk-1", "vm:103", "ct:104", "103-0", "mode", ""),
  { maxKeys: 4 },
);
const methodArb = fc.constantFrom("GET", "POST", "PUT", "DELETE");

describe("guardDecision", () => {
  it("P6: GET is never refused; read-only refuses every other method", () => {
    fc.assert(
      fc.property(methodArb, segmentsArb, paramsArb, fc.array(vmidNum, { maxLength: 3 }), (method, segments, body, protectedVmids) => {
        expect(guardDecision({ method: "GET", segments, body, readOnly: true, protectedVmids })).toBeNull();
        if (method !== "GET") expect(guardDecision({ method, segments, body, readOnly: true, protectedVmids })).not.toBeNull();
      }),
      { numRuns },
    );
  });

  it("P7: protecting more guests never lets a refused request through (monotone in PROTECTED_VMIDS)", () => {
    fc.assert(
      fc.property(methodArb, segmentsArb, paramsArb, fc.array(vmidNum, { maxLength: 3 }), fc.array(vmidNum, { maxLength: 3 }), (method, segments, body, p, q) => {
        const small = guardDecision({ method, segments, body, readOnly: false, protectedVmids: p });
        const big = guardDecision({ method, segments, body, readOnly: false, protectedVmids: [...new Set([...p, ...q])] });
        if (small !== null) expect(big).not.toBeNull();
      }),
      { numRuns },
    );
  });

  it("P7b: the decision does not depend on the letter case of the path", () => {
    fc.assert(
      fc.property(methodArb, segmentsArb, paramsArb, fc.array(vmidNum, { maxLength: 3 }), (method, segments, body, protectedVmids) => {
        // Volume ids (after content/) are case-sensitive in PVE; only route words are compared.
        const upper = segments.map((s, i) => (i >= 5 && segments[4] === "content" ? s : s.toUpperCase()));
        const a = guardDecision({ method, segments, body, readOnly: false, protectedVmids });
        const b = guardDecision({ method, segments: upper, body, readOnly: false, protectedVmids });
        expect(a === null).toBe(b === null);
      }),
      { numRuns },
    );
  });
});

describe("guardDecision id lists", () => {
  const paths = ["nodes/pve/stopall", "nodes/pve/suspendall", "nodes/pve/migrateall", "cluster/bulk-action/guest/shutdown", "cluster/bulk-action/guest/migrate"];
  const list = fc.array(fc.constantFrom("104", "105", "103", "0103", ",", ";", " ", "x", "-"), { maxLength: 8 }).map((xs) => xs.join(""));
  it("P12: a bulk action passes only with at least one guest id, all plain digits and none protected", () => {
    fc.assert(
      fc.property(fc.constantFrom(...paths), list, (path, vms) => {
        if (guardDecision({ method: "POST", segments: path.split("/"), body: { vms }, readOnly: false, protectedVmids: [103] }) !== null) return;
        const ids = vms.split(/[,; ]+/).filter(Boolean);
        expect(ids.length).toBeGreaterThan(0);
        for (const id of ids) expect(/^\d+$/.test(id) && Number(id) !== 103).toBe(true);
      }),
      { numRuns: Math.max(numRuns, 500), examples: [["nodes/pve/stopall", ","]] },
    );
  });
});

describe("volumeOwners", () => {
  it("P8: every canonical PVE volume id of guest N names N as an owner", () => {
    const store = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);
    const id = fc.integer({ min: 100, max: 999_999_999 });
    const volid = fc.oneof(
      fc.tuple(store, fc.constantFrom("vm", "base", "subvol", "basevol"), id, fc.nat(9)).map(([s, k, n, d]) => ({ v: `${s}:${k}-${n}-disk-${d}`, n })),
      fc.tuple(store, id, fc.nat(9)).map(([s, n, d]) => ({ v: `${s}:${n}/vm-${n}-disk-${d}.qcow2`, n })),
      fc.tuple(store, fc.constantFrom("qemu", "lxc"), id).map(([s, k, n]) => ({ v: `${s}:backup/vzdump-${k}-${n}-2024_01_01-00_00_00.vma.zst`, n })),
      fc.tuple(store, fc.constantFrom("vm", "ct"), id).map(([s, k, n]) => ({ v: `${s}:backup/${k}/${n}/2024-01-01T00:00:00Z`, n })),
    );
    fc.assert(
      fc.property(volid, ({ v, n }) => {
        expect(volumeOwners(v)).toContain(n);
      }),
      { numRuns },
    );
  });
});

/** PVE's own reading of a query or form (PVE::APIServer::AnyEvent::decode_urlencoded): split on `&`
 *  and `;`, then on `=`, and whatever follows a second `=` is dropped. */
function pveDecode(data: string): Record<string, string | undefined> {
  const res: Record<string, string | undefined> = Object.create(null);
  const plain = (s: string) => Buffer.from(s.replace(/\+/g, " ").replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8");
  for (const kv of data.split(/[&;]/).filter(Boolean)) {
    const [k, v] = kv.split("=");
    res[plain(k!)] = v === undefined ? undefined : plain(v);
  }
  return res;
}

describe("canonicalQuery", () => {
  it("P11: PVE reads the query that is sent on exactly as the guards read the one that came", () => {
    // What the route lets through before this (routes/pve.ts), from pieces that matter for parsing.
    const piece = fc.constantFrom("vmid", "delete", "scsi1", "103", "unused0", "=", "==", "&", "+", "%3D", "%26", "%3B", "%25", "%2B", "%20", "%zz", "%", "%c3%a9", "%ff", ",", ":", "/", "?", "local-lvm:vm-103-disk-0");
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 12 }).map((xs) => xs.join("")), (raw) => {
        const seen = mergeParams("", raw);
        if (typeof seen === "string") return;
        const sent = pveDecode(canonicalQuery(raw));
        for (const [k, v] of Object.entries(seen)) expect(sent[k] ?? "").toBe(v);
        expect(Object.keys(sent).sort()).toEqual(Object.keys(seen).sort());
      }),
      { numRuns: Math.max(numRuns, 500), examples: [["scsi1=local-lvm:vm-103-disk-0=z"], ["delete=unused0=x"], ["a"], ["=b=c"]] },
    );
  });
});
