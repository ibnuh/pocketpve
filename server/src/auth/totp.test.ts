import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCode,
  generateTotpSecret,
  hashRecoveryCode,
  matchHash,
  normalizeRecoveryCode,
  otpauthUri,
  totpCode,
  verifyTotp,
} from "./totp.ts";

// RFC 6238 appendix B, SHA-1: the key is the ASCII string "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const VECTORS: [number, string][] = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];

describe("TOTP", () => {
  it("matches the RFC 6238 test vectors", () => {
    for (const [t, code] of VECTORS) expect(totpCode(RFC_SECRET, t * 1000, 8)).toBe(code);
  });

  it("round-trips base32 and rejects other characters", () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255, 7, 9]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(base32Decode("gezd gnbv====")?.toString()).toBe("12345");
    expect(base32Decode("ABC1")).toBeNull();
    expect(generateTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });

  it("accepts the codes of one step either side, and nothing further", () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpCode(secret, now), null, now)).toBe(step);
    expect(verifyTotp(secret, totpCode(secret, now - 30_000), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(secret, now + 30_000), null, now)).toBe(step + 1);
    expect(verifyTotp(secret, totpCode(secret, now - 60_000), null, now)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, now + 90_000), null, now)).toBeNull();
  });

  it("refuses a code from a step already used (no replay)", () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const step = verifyTotp(secret, totpCode(secret, now), null, now)!;
    expect(verifyTotp(secret, totpCode(secret, now), step, now + 5000)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, now - 30_000), step, now)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, now + 30_000), step, now + 30_000)).toBe(step + 1);
  });

  it("ignores spaces and refuses malformed codes", () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const code = totpCode(secret, now);
    expect(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, null, now)).not.toBeNull();
    for (const bad of ["", "12345", "1234567", "abcdef", `${code}0`]) expect(verifyTotp(secret, bad, null, now)).toBeNull();
  });

  it("builds the otpauth URI authenticator apps read", () => {
    const uri = new URL(otpauthUri("JBSWY3DPEHPK3PXP", "pocket.example.dev"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/PocketPVE:pocket.example.dev");
    expect(Object.fromEntries(uri.searchParams)).toEqual({ secret: "JBSWY3DPEHPK3PXP", issuer: "PocketPVE", algorithm: "SHA1", digits: "6", period: "30" });
  });
});

describe("recovery codes", () => {
  it("are unique, readable and normalised before hashing", async () => {
    const codes = new Set(Array.from({ length: 200 }, generateRecoveryCode));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^[a-km-np-z2-9]{4}-[a-km-np-z2-9]{4}-[a-km-np-z2-9]{4}$/);
    const code = [...codes][0]!;
    expect(normalizeRecoveryCode(` ${code.toUpperCase().replace(/-/g, " ")} `)).toBe(code.replace(/-/g, ""));
    const salt = Buffer.alloc(16, 7).toString("base64url");
    const hash = await hashRecoveryCode(code, salt);
    expect(hash).not.toContain(code.replace(/-/g, ""));
    expect(await hashRecoveryCode(code.toUpperCase(), salt)).toBe(hash);
    expect(await hashRecoveryCode(code, Buffer.alloc(16, 8).toString("base64url"))).not.toBe(hash);
    expect(matchHash(hash, ["AAAA", hash, hash])).toBe(1);
    expect(matchHash(hash, [])).toBe(-1);
  });
});
