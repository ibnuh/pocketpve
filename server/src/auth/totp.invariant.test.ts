// Invariants of TOTP and recovery codes (docs/invariants.md, rows O1-O4).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TOTP_STEP_S, base32Decode, base32Encode, generateRecoveryCode, normalizeRecoveryCode, totpCode, totpCounter, verifyTotp } from "./totp.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const STEP = TOTP_STEP_S * 1000;

describe("TOTP", () => {
  it("O1: base32Decode(base32Encode(bytes)) is the identity; decoding ignores case, spaces and padding", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), fc.boolean(), (bytes, mess) => {
        const enc = base32Encode(bytes);
        expect(enc).toMatch(/^[A-Z2-7]*$/);
        const text = mess ? `${enc.toLowerCase().replace(/(.{4})/g, "$1 ")}====` : enc;
        expect(base32Decode(text)).toEqual(Buffer.from(bytes));
      }),
      { numRuns },
    );
  });

  const secret = fc.uint8Array({ minLength: 10, maxLength: 32 }).map(base32Encode);
  const time = fc.integer({ min: 1_000_000_000_000, max: 4_000_000_000_000 });

  it("O2: a code made at t verifies within one step either side and returns the step it was made in", () => {
    fc.assert(
      fc.property(secret, time, fc.integer({ min: -1, max: 1 }), fc.nat(STEP - 1), (s, t, drift, jitter) => {
        const code = totpCode(s, t);
        const at = Math.floor(t / STEP) * STEP + drift * STEP + jitter;
        const hit = verifyTotp(s, code, null, at);
        // Another step in the window may produce the same 6 digits (1 in 10^6): then the earliest wins.
        expect(hit).not.toBeNull();
        expect(hit!).toBeLessThanOrEqual(totpCounter(t));
        expect(Math.abs(hit! - totpCounter(at))).toBeLessThanOrEqual(1);
      }),
      { numRuns },
    );
  });

  it("O3: a step is never accepted twice: the accepted step is always after lastCounter", () => {
    fc.assert(
      fc.property(secret, time, (s, t) => {
        const code = totpCode(s, t);
        const first = verifyTotp(s, code, null, t);
        expect(first).not.toBeNull();
        expect(verifyTotp(s, code, first, t)).toBeNull();
        expect(verifyTotp(s, code, first, t + STEP)).toBeNull();
        const last = totpCounter(t) - 5 + (t % 11);
        const hit = verifyTotp(s, code, last, t);
        if (hit !== null) expect(hit).toBeGreaterThan(last);
      }),
      { numRuns },
    );
  });

  it("O4: recovery codes normalize to 12 characters of the alphabet, and normalizing is idempotent", () => {
    fc.assert(
      fc.property(fc.nat(10), (n) => {
        for (let i = 0; i <= n; i++) {
          const c = generateRecoveryCode();
          const norm = normalizeRecoveryCode(c);
          expect(norm).toMatch(/^[abcdefghjkmnpqrstuvwxyz23456789]{12}$/);
          expect(normalizeRecoveryCode(norm)).toBe(norm);
          expect(normalizeRecoveryCode(` ${c.toUpperCase().replace(/-/g, " - ")} `)).toBe(norm);
        }
      }),
      { numRuns },
    );
  });
});
