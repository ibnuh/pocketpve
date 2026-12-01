// Property tests for the PVE passthrough guards. Each property states the general rule behind
// a guard whose comment names the failure it prevents (see the comments in pvepath.ts).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { guardDecision, mergeParams, parsePvePath } from "./pvepath.ts";

/** Plain segments PVE uses: ids, node names, UPID-ish pieces. */
const plainSegment = fc.stringMatching(/^[A-Za-z0-9._:@!+=,~-]{1,12}$/).filter((s) => s !== "." && s !== "..");

/** Ways a client could spell a dot segment (once-encoded, any case, mixed). */
const dotSegment = fc.constantFrom(".", "..", "%2e", "%2E", ".%2e", "%2e.", "%2E%2e", "%2e%2E");

describe("parsePvePath (property)", () => {
  // pvepath.ts: "Each segment is decoded exactly once and must then be plain: that rules out `..`".
  it("never yields a dot segment, wherever and however it is spelled in the raw path", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(plainSegment, dotSegment), { minLength: 1, maxLength: 8 }), (parts) => {
        const segments = parsePvePath(parts.join("/"));
        if (segments === null) return;
        for (const s of segments) {
          expect(s).not.toBe(".");
          expect(s).not.toBe("..");
        }
      }),
    );
  });

  it("decodes plain segments back to themselves, so a refusal is never needed for them", () => {
    fc.assert(
      fc.property(fc.array(plainSegment, { minLength: 1, maxLength: 8 }), (parts) => {
        expect(parsePvePath(parts.map(encodeURIComponent).join("/"))).toEqual(parts);
      }),
    );
  });
});

/** Parameter names, including the ones a plain object would treat specially. */
const paramName = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
  fc.constantFrom("__proto__", "constructor", "prototype", "toString", "hasOwnProperty"),
);
const paramValue = fc.stringMatching(/^[A-Za-z0-9 ,:.-]{0,10}$/);

/** `name` with some of its characters percent-encoded: URLSearchParams decodes it back. */
const spell = (name: string, mask: boolean[]) =>
  [...name].map((ch, i) => (mask[i % mask.length] ? `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}` : ch)).join("");

describe("mergeParams (property)", () => {
  // pvepath.ts: PVE joins a repeated name and lets the query string win, so "a name may appear
  // once, in one of the two places"; app.test.ts "refuses a parameter sent twice".
  it("refuses any name sent twice, in the body, the query or both, however it is encoded", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(paramName, paramValue), { minLength: 1, maxLength: 6, selector: ([k]) => k }),
        fc.nat(),
        paramValue,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        // Where the first and the second copy go: [first, second].
        fc.constantFrom(["form", "form"], ["query", "query"], ["form", "query"], ["query", "form"]),
        fc.nat(),
        (pairs, pick, second, mask, [first, again], at) => {
          const dup = pairs[pick % pairs.length]![0];
          const enc = (k: string, v: string) => `${k}=${encodeURIComponent(v)}`;
          const base = pairs.map(([k, v]) => enc(k, v));
          const extra = `${spell(dup, mask)}=${encodeURIComponent(second)}`;
          const form: string[] = first === "form" ? [...base] : [];
          const query: string[] = first === "query" ? [...base] : [];
          const target = again === "form" ? form : query;
          target.splice(at % (target.length + 1), 0, extra);
          expect(typeof mergeParams(form.join("&"), query.join("&"))).toBe("string");
        },
      ),
    );
  });

  // pvepath.ts: "a value may not hold a NUL (PVE's multi-value separator)".
  it("refuses a NUL in any name or value, in the body or the query, however it is encoded", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(paramName, paramValue), { minLength: 1, maxLength: 5, selector: ([k]) => k }),
        fc.nat(),
        fc.nat(),
        fc.constantFrom("name", "value"),
        fc.constantFrom("%00", "\u0000"),
        fc.boolean(),
        (pairs, pick, pos, part, nul, inQuery) => {
          const i = pick % pairs.length;
          const [k, v] = pairs[i]!;
          const put = (s: string) => {
            const at = pos % (s.length + 1);
            return `${s.slice(0, at)}${nul}${s.slice(at)}`;
          };
          const list = pairs.map(([a, b], j) =>
            j !== i ? `${a}=${encodeURIComponent(b)}` : part === "name" ? `${put(k)}=${encodeURIComponent(v)}` : `${k}=${put(encodeURIComponent(v))}`,
          );
          const s = list.join("&");
          expect(typeof (inQuery ? mergeParams("", s) : mergeParams(s, ""))).toBe("string");
        },
      ),
    );
  });

  // pvepath.test.ts "cannot be tricked by __proto__": every name is kept as an own entry.
  it("keeps every distinct name as its own entry with its own value, prototype names included", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.tuple(paramName, paramValue), { maxLength: 6, selector: ([k]) => k }), fc.nat(), (pairs, split) => {
        const cut = pairs.length === 0 ? 0 : split % (pairs.length + 1);
        const enc = (list: [string, string][]) => new URLSearchParams(list).toString();
        const merged = mergeParams(enc(pairs.slice(0, cut)), enc(pairs.slice(cut)));
        expect(typeof merged).toBe("object");
        const m = merged as Record<string, string>;
        expect(Object.keys(m).sort()).toEqual(pairs.map(([k]) => k).sort());
        for (const [k, v] of pairs) {
          expect(Object.hasOwn(m, k)).toBe(true);
          expect(m[k]).toBe(v);
        }
      }),
    );
  });
});

const PROTECTED = [103, 2000];
const protectedId = fc.constantFrom(...PROTECTED);
const freeId = fc.integer({ min: 100, max: 99999 }).filter((n) => !PROTECTED.includes(n));
/** Something that is not plain digits but that `Number()` or `parseInt` would read as a number. */
const sneakyId = fc.oneof(
  fc.integer({ min: 1, max: 99999 }).map((n) => `${n}e0`),
  fc.integer({ min: 1, max: 99999 }).map((n) => `0x${n.toString(16)}`),
  fc.integer({ min: 1, max: 99999 }).map((n) => `${n}.0`),
  fc.integer({ min: 1, max: 99999 }).map((n) => `+${n}`),
  fc.integer({ min: 1, max: 999 }).map((n) => `${n}e2`),
);
const zeroPadded = (n: number, zeros: number) => `${"0".repeat(zeros)}${n}`;

const guard = (method: string, path: string, body: Record<string, unknown> = {}) =>
  guardDecision({ method, segments: path.split("/"), body, readOnly: false, protectedVmids: PROTECTED });

describe("guardDecision id lists (property)", () => {
  // pvepath.ts idList: "anything that is not plain digits becomes NaN (fails closed)".
  it("refuses a bulk action whose vms list holds a protected id (any zero padding) or anything that is not plain digits", () => {
    fc.assert(
      fc.property(
        fc.array(freeId, { maxLength: 4 }),
        fc.oneof(
          fc.tuple(protectedId, fc.nat({ max: 3 })).map(([n, z]) => zeroPadded(n, z)),
          sneakyId,
        ),
        fc.nat(),
        fc.constantFrom(",", ";", " ", ", "),
        fc.constantFrom("stopall", "suspendall", "migrateall"),
        (free, bad, at, sep, action) => {
          const list = free.map(String);
          list.splice(at % (list.length + 1), 0, bad);
          expect(guard("POST", `nodes/pve/${action}`, { vms: list.join(sep) })).toMatch(/protected/);
        },
      ),
    );
  });

  it("lets a bulk action through when every id is plain digits and none is protected", () => {
    fc.assert(
      fc.property(fc.array(freeId, { minLength: 1, maxLength: 5 }), fc.constantFrom(",", ";", " "), (free, sep) => {
        expect(guard("POST", "nodes/pve/stopall", { vms: free.join(sep) })).toBeNull();
      }),
    );
  });

  // pvepath.ts: "Compare numerically ("0103" is 103) and treat anything that is not plain digits as protected."
  it("treats a guest path whose id is a padded protected id, or not plain digits, as protected", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.tuple(protectedId, fc.nat({ max: 3 })).map(([n, z]) => zeroPadded(n, z)),
          sneakyId,
        ),
        fc.constantFrom("qemu", "lxc"),
        fc.constantFrom(["POST", "status/stop"], ["PUT", "config"], ["DELETE", ""], ["POST", "status/reboot"]),
        (id, type, [method, rest]) => {
          const path = `nodes/pve/${type}/${id}${rest ? `/${rest}` : ""}`;
          expect(guard(method!, path)).toMatch(/protected/);
        },
      ),
    );
  });
});

describe("guardDecision backups of a protected guest (property)", () => {
  // pvepath.ts: "`delete=remove` (or mode) would bring the default back after the check", and
  // "Runs and jobs prune by default (remove=1); they must opt out".
  const selectsProtected = fc.oneof(
    protectedId.map((id) => ({ vmid: String(id) })),
    fc.constant({ all: 1 }),
    fc.constant({ pool: "prod" }),
  );
  const caseOf = (s: string, mask: boolean[]) => [...s].map((c, i) => (mask[i % mask.length] ? c.toUpperCase() : c)).join("");

  it("refuses a job edit that deletes mode or remove, whatever the case, separator or position", () => {
    fc.assert(
      fc.property(
        selectsProtected,
        fc.constantFrom("mode", "remove"),
        fc.array(fc.constantFrom("comment", "mailto", "notes-template", "schedule"), { maxLength: 3 }),
        fc.nat(),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        fc.constantFrom(",", ";", " ", ", "),
        (sel, key, others, at, mask, sep) => {
          const keys: string[] = [...others];
          keys.splice(at % (keys.length + 1), 0, caseOf(key, mask));
          const body = { ...sel, mode: "snapshot", remove: 0, delete: keys.join(sep) };
          expect(guard("PUT", "cluster/backup/job1", body)).toMatch(/protected/);
        },
      ),
    );
  });

  it("refuses a backup run that would prune (remove missing or any truthy spelling)", () => {
    fc.assert(
      fc.property(selectsProtected, fc.constantFrom(undefined, 1, "1", "yes", "true", "on", "TRUE"), (sel, remove) => {
        const body: Record<string, unknown> = { ...sel, mode: "snapshot" };
        if (remove !== undefined) body.remove = remove;
        expect(guard("POST", "nodes/pve/vzdump", body)).toMatch(/protected/);
      }),
    );
  });
});
