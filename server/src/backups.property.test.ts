// Property test for reading an LVM volume group from a device-mapper name.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mapperVg } from "./backups.ts";

/** An LVM name (VG or LV): letters, digits and `+_.-`, never starting with a dash. */
const lvmName = fc.stringMatching(/^[A-Za-z0-9+_.][A-Za-z0-9+_.-]{0,11}$/);
/** How device-mapper names `vg/lv`: each dash inside a name doubled, one dash between them. */
const dmName = (vg: string, lv: string) => `${vg.replaceAll("-", "--")}-${lv.replaceAll("-", "--")}`;

describe("mapperVg (property)", () => {
  // backups.ts: "LVM doubles a dash inside a name: `my--vg-root` is VG `my-vg`".
  it("recovers the volume group from any /dev/mapper name, dashes in either name included", () => {
    fc.assert(
      fc.property(lvmName, lvmName, (vg, lv) => {
        expect(mapperVg(`/dev/mapper/${dmName(vg, lv)}`)).toBe(vg);
      }),
    );
  });
});
