import { describe, expect, it } from "vitest";
import { signTx, verifyTx } from "./oidc.ts";

describe("OIDC transaction cookie", () => {
  const key = "0123456789abcdef".repeat(3);
  const now = Math.floor(Date.now() / 1000);
  const token = signTx(key, { state: "s", nonce: "n", verifier: "v", redirectUri: "https://app.test/cb", purpose: "signin", iat: now });

  it("verifies the spelling it issued", () => {
    expect(verifyTx(key, token, now)?.state).toBe("s");
  });

  it("refuses other spellings of the same signature (a character outside the alphabet, extra low bits)", () => {
    expect(verifyTx(key, `${token}!`, now)).toBeNull();
    const last = token.at(-1)!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const sibling = alphabet[alphabet.indexOf(last) ^ 1]!; // same high bits, different unused low bit
    expect(verifyTx(key, token.slice(0, -1) + sibling, now)).toBeNull();
  });
});
