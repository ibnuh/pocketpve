// Property test for reading PVE's loosely typed booleans and numbers in the migrate precheck.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMigratePrecheck } from "./cluster.ts";

const yes = fc.constantFrom<unknown>(1, "1", true);
const no = fc.constantFrom<unknown>(0, "0", false, undefined, null, "");
const anyFlag = fc.oneof(yes.map((v) => [v, true] as const), no.map((v) => [v, false] as const));

describe("parseMigratePrecheck (property)", () => {
  // cluster.ts: "PVE sends booleans as 0/1 (and sometimes as "0"/"1" or true/false)".
  it("reads every spelling of a PVE boolean, and a size sent as a number or a string", () => {
    fc.assert(
      fc.property(anyFlag, anyFlag, anyFlag, anyFlag, anyFlag, fc.nat(), fc.boolean(), (cd, ci, un, vs, run, size, sizeAsString) => {
        const p = parseMigratePrecheck({
          running: run[0],
          local_disks: [{ volid: "local:100/vm-100-disk-0.qcow2", size: sizeAsString ? String(size) : size, cdrom: cd[0], is_cloudinit: ci[0], is_unused: un[0], is_vmstate: vs[0] }],
        });
        const d = p.localDisks[0]!;
        expect([d.cdrom, d.cloudinit, d.unused, d.vmstate]).toEqual([cd[1], ci[1], un[1], vs[1]]);
        expect(d.size).toBe(size);
        if (run[0] !== undefined) expect(p.running).toBe(run[1]);
      }),
    );
  });
});
