// Property test for building storage volume paths.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentPath } from "./guest-queries.ts";

/** A volume id part: anything a file name on a storage may hold except "/". */
const part = fc.string({ unit: "grapheme", minLength: 1, maxLength: 10 }).filter((s) => !s.includes("/"));

describe("contentPath (property)", () => {
  // guest-queries.ts: "A volume id contains a slash ... which the proxy wants as a literal "/"
  // (it rejects "%2F"), so each part of the volid becomes its own path segment";
  // guest-queries.test.ts "still encodes every other unsafe character per segment".
  it("turns every part of a volume id into its own encoded segment, never %2F, and decodes back to the volume id", () => {
    fc.assert(
      fc.property(fc.array(part, { minLength: 1, maxLength: 4 }), (parts) => {
        const volid = parts.join("/");
        const p = contentPath("pve", "local", volid);
        expect(p).not.toMatch(/%2F/i);
        const segs = p.split("/");
        expect(segs.slice(0, 5)).toEqual(["nodes", "pve", "storage", "local", "content"]);
        expect(segs.slice(5).map(decodeURIComponent)).toEqual(parts);
        for (const s of segs.slice(5)) expect(s).toBe(encodeURIComponent(decodeURIComponent(s)));
      }),
    );
  });
});
