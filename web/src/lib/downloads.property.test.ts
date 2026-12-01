// Property test for download file-name validation.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DOWNLOAD_CONTENT, validateFilename } from "./downloads.ts";

const part = fc.stringMatching(/^[A-Za-z0-9 _.()-]{0,12}$/);

describe("validateFilename (property)", () => {
  // downloads.ts: "refuses slashes outright (PVE would quietly keep only the part after the last one)".
  it("refuses any name with a / or \\ anywhere, even when the part after it would be a valid name", () => {
    fc.assert(
      fc.property(
        part,
        fc.constantFrom("/", "\\"),
        fc.constantFrom("debian.iso", "alpine.tar.zst", "disk.qcow2", "x.img"),
        fc.constantFrom(...DOWNLOAD_CONTENT),
        (before, slash, after, content) => {
          const r = validateFilename(`${before}${slash}${after}`, content);
          expect(r.error).toBeDefined();
        },
      ),
    );
  });
});
