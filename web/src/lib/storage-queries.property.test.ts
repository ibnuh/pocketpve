// Property test for reading PVE's loosely typed numbers.
import * as fc from "fast-check";
import { replaceEqualDeep } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { ClusterResource, GuestResource } from "./pve-types.ts";
import { selectGuestLabels, sortVolumes, toNum } from "./storage-queries.ts";

describe("toNum (property)", () => {
  // storage-queries.ts: "PVE sends some numbers as strings ("1793501047", "5425") or as "N/A"".
  it("reads a finite number the same as a number or as its string, padded or not", () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true })), fc.constantFrom("", " ", "\t"), (n, pad) => {
        expect(toNum(n)).toBe(n);
        expect(toNum(`${pad}${String(n)}${pad}`)).toBe(Object.is(n, -0) ? 0 : n);
      }),
    );
  });

  it("answers a finite number or undefined for anything at all, never NaN or Infinity", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("N/A", "", " ", "Infinity", "-Infinity", "1e400", "NaN", "0x", "--1", Number.NaN, Number.POSITIVE_INFINITY, null, undefined, true, false),
          fc.string({ maxLength: 8 }),
          fc.anything({ maxDepth: 1 }),
        ),
        (v) => {
          const n = toNum(v);
          if (n !== undefined) expect(Number.isFinite(n)).toBe(true);
        },
      ),
    );
  });
});

describe("sortVolumes by name (property)", () => {
  // Volume ids built from the pieces that make collation differ: digit runs, leading zeros,
  // case, punctuation and accents, plus arbitrary text.
  const piece = fc.oneof(
    fc.constantFrom("vm-", "base-", "disk-", "vzdump-qemu-", "local:", "backup/", "iso/", "0", "00", "2", "10", "100", "a", "A", "é", "e", "-", "_", ".", " ", "(", "~"),
    fc.string({ unit: "grapheme", maxLength: 3 }),
  );
  const volid = fc.array(piece, { maxLength: 8 }).map((p) => p.join(""));

  it("is the order localeCompare with numeric: true gives", () => {
    fc.assert(
      fc.property(fc.array(volid, { maxLength: 30 }), (ids) => {
        const sorted = sortVolumes(ids.map((id) => ({ volid: id })), "name").map((v) => v.volid);
        expect(sorted).toEqual([...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
      }),
    );
  });
});

describe("selectGuestLabels (property)", () => {
  const guest = fc.record({
    vmid: fc.integer({ min: 100, max: 999_999 }),
    type: fc.constantFrom("qemu" as const, "lxc" as const),
    name: fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
  });
  const guests = fc
    .uniqueArray(guest, { minLength: 1, maxLength: 8, selector: (g) => g.vmid })
    .map((list) => list.map((g): GuestResource => ({ ...g, id: `${g.type}/${g.vmid}`, node: "n", status: "running", cpu: 0.1, mem: 1, uptime: 1 })));
  const live = fc.record({ cpu: fc.double({ min: 0, max: 1, noNaN: true }), mem: fc.nat(), uptime: fc.nat() });
  /** What React Query does with the selected value of a new poll. */
  const next = (before: ClusterResource[], after: ClusterResource[]) => {
    const prev = selectGuestLabels(before);
    return { prev, shared: replaceEqualDeep(prev, selectGuestLabels(after)) };
  };

  it("keeps its identity when only live numbers, status or row order change", () => {
    fc.assert(
      fc.property(guests, live, (list, l) => {
        const after = list.map((g): GuestResource => ({ ...g, ...l, status: "stopped" })).reverse();
        const { prev, shared } = next(list, after);
        expect(shared).toBe(prev);
      }),
    );
  });

  it("changes when a guest is renamed, added or removed", () => {
    fc.assert(
      fc.property(guests, (list) => {
        const [first, ...rest] = list as [GuestResource, ...GuestResource[]];
        const renamed = [{ ...first, name: `${first.name ?? ""}x` }, ...rest];
        const added = [...list, { ...first, vmid: 1_000_000 }];
        for (const after of [renamed, added, rest]) {
          const { prev, shared } = next(list, after);
          expect(shared).not.toBe(prev);
        }
      }),
    );
  });
});
