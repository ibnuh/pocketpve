// Invariants of the terminal websocket framing (docs/invariants.md, rows W1-W3).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseTermFrame } from "./shell.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

// The browser's encoder, loaded at run time: a static import would make `tsc -p server` check
// web code against the server's lib settings (no DOM).
const WEB = "../../web/src/lib/term-socket.ts";
const { encodeInput, encodeResize } = (await import(/* @vite-ignore */ WEB)) as {
  encodeInput: (data: string, maxBytes?: number) => string[];
  encodeResize: (cols: number, rows: number) => string | undefined;
};

/** The browser side's encoding (web/src/lib/term-socket.ts writes the same shape). */
const inputFrame = (data: Buffer) => Buffer.concat([Buffer.from(`0:${data.length}:`, "latin1"), data]);

describe("parseTermFrame", () => {
  it("W1: parse(encode(input)) gives back exactly the bytes sent (any bytes, ':' and multi-byte included)", () => {
    fc.assert(
      fc.property(fc.oneof(fc.uint8Array({ minLength: 1, maxLength: 4096 }).map((b) => Buffer.from(b)), fc.string({ unit: "grapheme", minLength: 1, maxLength: 200 }).map((s) => Buffer.from(s, "utf8"))), (data) => {
        expect(parseTermFrame(inputFrame(data))).toEqual({ type: "input", data });
      }),
      { numRuns },
    );
  });

  it("W1b: the browser encoder and the server parser agree: the frames of any typed or pasted text carry exactly its UTF-8 bytes", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ unit: "grapheme", maxLength: 800 }), fc.string({ unit: "binary", maxLength: 3000 })), fc.integer({ min: 4, max: 2048 }), (text, max) => {
        const frames = encodeInput(text, max).map((f) => parseTermFrame(Buffer.from(f, "utf8")));
        for (const f of frames) expect(f?.type).toBe("input");
        const got = Buffer.concat(frames.map((f) => (f as { data: Buffer }).data));
        expect(got.equals(Buffer.from(text, "utf8"))).toBe(true);
      }),
      { numRuns },
    );
  });

  it("W2b: encodeResize output is accepted by the server whenever it is produced (sizes up to 1000)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -5, max: 1000 }), fc.integer({ min: -5, max: 1000 }), (c, r) => {
        const f = encodeResize(c, r);
        if (f !== undefined) expect(parseTermFrame(Buffer.from(f, "utf8"))).toEqual({ type: "resize", cols: c, rows: r });
      }),
      { numRuns },
    );
  });

  // W2c: the browser has no upper bound on the size it sends (encodeResize: cols >= 2,
  // rows >= 1); the server drops anything over MAX_DIM = 1000 without a reply, so the shell
  // keeps its old size. Shrunk: (2, 1001). Reachable: a zoomed-out browser on a wide or tall
  // screen. Low severity: a garbled full-screen program, no security effect.
  it("W2c: every resize the browser sends is applied by the server, clamped to 1000 (was a counterexample)", () => {
    expect(parseTermFrame(Buffer.from(encodeResize(2, 1001)!, "utf8"))).toEqual({ type: "resize", cols: 2, rows: 1000 });
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 100_000 }), fc.integer({ min: 1, max: 100_000 }), (c, r) => {
        const f = encodeResize(c, r);
        if (f !== undefined) expect(parseTermFrame(Buffer.from(f, "utf8"))).toEqual({ type: "resize", cols: Math.min(c, 1000), rows: Math.min(r, 1000) });
      }),
      { numRuns },
    );
  });

  it("W2: resize round trips for every size in range, is clamped above 1000 and refused below 1", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 0, max: 9999 }), (cols, rows) => {
        const r = parseTermFrame(Buffer.from(`1:${cols}:${rows}:`, "latin1"));
        if (cols >= 1 && rows >= 1) expect(r).toEqual({ type: "resize", cols: Math.min(cols, 1000), rows: Math.min(rows, 1000) });
        else expect(r).toBeNull();
      }),
      { numRuns },
    );
  });

  it("W3: any byte string parses to null or a frame whose data lies inside the frame and is at most the declared length", () => {
    fc.assert(
      fc.property(fc.oneof(fc.uint8Array({ maxLength: 64 }).map((b) => Buffer.from(b)), fc.tuple(fc.constantFrom("0:", "1:"), fc.string({ maxLength: 20 })).map(([a, b]) => Buffer.from(a + b, "latin1"))), (frame) => {
        const r = parseTermFrame(frame);
        if (r?.type === "input") {
          const colon = frame.indexOf(0x3a, 2);
          const declared = Number(frame.subarray(2, colon).toString("latin1"));
          expect(r.data.length).toBeGreaterThan(0);
          expect(r.data.length).toBeLessThanOrEqual(declared);
          expect(frame.subarray(colon + 1, colon + 1 + r.data.length).equals(r.data)).toBe(true);
        }
      }),
      { numRuns },
    );
  });
});
