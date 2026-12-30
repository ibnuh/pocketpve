// Property test for the terminal input framing.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeInput } from "./term-socket.ts";

const text = fc
  .array(fc.oneof(fc.string({ unit: "grapheme", maxLength: 6 }), fc.constantFrom("é", "😀", "中文", "👩‍👩‍👧", "a", "\r\n", "\u0000")), { maxLength: 40 })
  .map((xs) => xs.join(""));
const enc = new TextEncoder();
const dec = new TextDecoder();

describe("encodeInput (property)", () => {
  // term-socket.ts: "UTF-8 byte length of a string (NOT its .length)" and "split on code-point
  // boundaries so that no frame carries more than `maxBytes`"; term-socket.test.ts "uses the
  // UTF-8 byte length, not the string length".
  it("frames any text as 0:<UTF-8 bytes>:<payload>, never over the limit or splitting a character, losing nothing", () => {
    fc.assert(
      fc.property(text, fc.integer({ min: 4, max: 64 }), (data, max) => {
        const frames = encodeInput(data, max);
        let joined = "";
        for (const f of frames) {
          const m = /^0:(\d+):([\s\S]*)$/.exec(f);
          expect(m).not.toBeNull();
          const payload = m![2]!;
          const n = Number(m![1]);
          expect(n).toBe(enc.encode(payload).length);
          expect(n).toBeGreaterThan(0);
          expect(n).toBeLessThanOrEqual(max);
          // A well-formed payload survives a UTF-8 round trip: no half surrogate pair.
          expect(dec.decode(enc.encode(payload))).toBe(payload);
          joined += payload;
        }
        expect(joined).toBe(data);
      }),
    );
  });
});
