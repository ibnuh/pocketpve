// Property tests for backup coverage: the verdicts are those of the plain way to work them out.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { plainCoverage } from "./backups.reference.ts";
import { computeCoverage, type CoverageInput } from "./backups.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

// Few names and ids, so that they meet: storages on one disk, one path or one name, files listed
// twice, guests in several jobs, backups of guests that are gone.
const node = fc.constantFrom("pve1", "pve2", "pve3");
const store = fc.constantFrom("local", "disk", "nas", "gone");
const vmid = fc.integer({ min: 100, max: 107 });
const few = <T>(of: fc.Arbitrary<T>, maxLength = 4) => fc.array(of, { maxLength });
const NOW = 1_790_000_000;
const at = fc.integer({ min: NOW - 5 * 86_400, max: NOW + 3600 });
const disk = fc.record({ devpath: fc.constantFrom("/dev/sda", "/dev/sdb"), serial: fc.constant("S"), health: fc.constantFrom("PASSED", "FAILED", ""), pending: fc.integer({ min: 0, max: 1 }) });
const maybe = <T extends object>(of: fc.Arbitrary<T>) => fc.oneof(fc.constant({} as Partial<T>), of);

const input: fc.Arbitrary<CoverageInput> = fc
  .record({
    guests: fc.uniqueArray(fc.record({ vmid, type: fc.constantFrom("qemu" as const, "lxc" as const), node, template: fc.boolean() }), { selector: (g) => g.vmid, maxLength: 8 }),
    storages: fc.uniqueArray(
      fc
        .tuple(fc.record({ storage: store, type: fc.constant("dir"), content: fc.constantFrom(["backup"], ["backup", "images"], ["images"]), shared: fc.boolean(), disabled: fc.boolean(), nodes: few(node, 2) }), maybe(fc.record({ path: fc.constantFrom("/a", "/a/", "/b", "/") })))
        .map(([s, path]) => ({ ...s, ...path, content: [...s.content] })),
      { selector: (s) => s.storage },
    ),
    volumes: fc.array(
      fc.record({ node, storage: store, volid: fc.tuple(store, fc.integer({ min: 0, max: 9 })).map(([s, n]) => `${s}:backup/${n}`), vmid: fc.oneof({ weight: 9, arbitrary: vmid }, { weight: 1, arbitrary: fc.constant(null) }), ctime: at, size: fc.integer({ min: 0, max: 1000 }), protected: fc.boolean() }),
      { maxLength: 40 },
    ),
    unreadStorages: few(fc.constantFrom("pve1/local", "pve2/disk"), 2),
    offlineNodes: few(node, 2),
    jobs: few(
      fc
        .tuple(fc.record({ id: fc.constantFrom("a", "b", "c"), enabled: fc.boolean(), all: fc.boolean(), vmid: few(vmid), exclude: few(vmid) }), maybe(fc.record({ pool: fc.constantFrom("prod", "lab") })), maybe(fc.record({ node })))
        .map(([job, pool, on]) => ({ ...job, ...pool, ...on })),
      6,
    ),
    pools: maybe(fc.record({ prod: few(vmid) })),
    tasks: few(
      fc.tuple(fc.record({ upid: fc.constantFrom("U1", "U2", "U3", "U4"), node, id: fc.constantFrom("", "", "100", "x"), starttime: at }), maybe(fc.record({ endtime: at, status: fc.constantFrom("OK", "WARNINGS: 1", "job errors") }))).map(([task, end]) => ({ ...task, ...end })),
      8,
    ),
    runLogs: fc.dictionary(fc.constantFrom("U1", "U2", "U3"), few(fc.record({ vmid, ok: fc.boolean(), error: fc.constantFrom("no space", "did not finish") }))),
    excludedVolumes: few(fc.record({ vmid, id: fc.constantFrom("mp0", "mp1"), name: fc.constantFrom("/x", "/y"), reason: fc.constantFrom("disabled", "not a volume") }), 6),
    devices: fc.uniqueArray(fc.record({ node, storage: store, source: fc.constant("/dev/sda1"), disks: few(disk, 2) }), { selector: (d) => `${d.node}/${d.storage}`, maxLength: 5 }),
    staleDays: fc.integer({ min: 1, max: 4 }),
  })
  .map((x) => ({ ...x, now: NOW * 1000, deviceNote: null, pools: x.pools as Record<string, number[]> }));

describe("backup coverage (property)", () => {
  it("K1: every verdict, count and order is that of looking at each backup and job for each guest", () => {
    fc.assert(
      fc.property(input, (facts) => {
        const before = structuredClone(facts);
        // As text: the order of the fields and lists counts too.
        expect(JSON.stringify(computeCoverage(facts))).toBe(JSON.stringify(plainCoverage(facts)));
        expect(facts).toEqual(before);
      }),
      { numRuns },
    );
  });
});
