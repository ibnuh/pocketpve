// Set-up that several server tests share. Nothing outside the tests imports this.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { AuthStore } from "./auth/store.ts";
import type { Pve } from "./pve.ts";

/** The smallest environment `loadConfig` accepts, with one host. */
export const TEST_ENV = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};

/** Everything of a fake `Pve` but `request`: no websocket, and a host called `node`. */
export const pveStub = (node: string | null): Omit<Pve, "request"> => ({
  websocket: () => {
    throw new Error("not used");
  },
  localNode: async () => node,
  close: async () => {},
});

/** The address the passkeys of `softwarePasskey` belong to. */
export const PASSKEY_ORIGIN = "https://pocket.example.dev";

/** Stores a passkey with a software key and returns its answer to a challenge. */
export function softwarePasskey(store: AuthStore, extra: Partial<AuthStore["data"]["passkeys"][number]> = {}) {
  const rpId = new URL(PASSKEY_ORIGIN).host;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const xy = (v: string) => Buffer.from(v, "base64url");
  // COSE: kty EC2, alg ES256, crv P-256, x, y.
  const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), xy(jwk.x!), Buffer.from("225820", "hex"), xy(jwk.y!)]);
  const id = randomBytes(16).toString("base64url");
  store.data.passkeys.push({ id, publicKey: cose.toString("base64url"), counter: 0, transports: [], rpId, origin: PASSKEY_ORIGIN, name: "key", createdAt: Date.now(), lastUsedAt: null, backedUp: false, ...(extra.owner ? { ownerConfirmedAt: Math.floor(Date.now() / 1000) } : {}), ...extra });
  return (challenge: string, at = PASSKEY_ORIGIN, flags = 0x05) => {
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: at }));
    // rpIdHash, flags (present and verified by default), counter 0.
    const data = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 0])]);
    const signature = sign("sha256", Buffer.concat([data, createHash("sha256").update(client).digest()]), privateKey);
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: client.toString("base64url"), authenticatorData: data.toString("base64url"), signature: signature.toString("base64url") },
    };
  };
}
