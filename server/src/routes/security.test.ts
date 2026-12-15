import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { AuthStore } from "../auth/store.ts";
import { totpCode } from "../auth/totp.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { readCookie, signSession, verifySession } from "../session.ts";
import { PASSKEY_OPTIONS_PER_MINUTE } from "../auth/kit.ts";

const env = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};

function setup(extra: Record<string, string> = {}, store = AuthStore.memory()) {
  const config = loadConfig({ ...env, ...extra });
  const pve: Pve = {
    request: async () => ({ status: 200, data: null }),
    websocket: () => {
      throw new Error("not used");
    },
    localNode: async () => "proxmox",
    close: async () => {},
  };
  const app = createApp({
    config,
    hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve }))),
    vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
    distDir: "/nonexistent",
    auth: store,
  });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie,
        host: "pocket.example.dev",
        "x-requested-with": "pocketpve",
        "content-type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const login = (body: unknown) => send("/api/auth/login", body, { cookie: "" });
  const sessionOf = (res: Response) => verifySession(config.sessionKey, /pp_session=([^;]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1]);
  return { app, config, store, send, login, sessionOf };
}

/** Enrols TOTP through the API; returns the secret and the recovery codes. */
async function enrol(t: ReturnType<typeof setup>) {
  const setupRes = await t.send("/api/security/totp/setup", { password: "correct horse" });
  expect(setupRes.status).toBe(200);
  const { secret, uri } = (await setupRes.json()) as { secret: string; uri: string };
  expect(uri).toContain(`secret=${secret}`);
  const enable = await t.send("/api/security/totp/enable", { code: totpCode(secret) });
  expect(enable.status).toBe(200);
  const { recoveryCodes } = (await enable.json()) as { recoveryCodes: string[] };
  return { secret, recoveryCodes };
}

describe("security settings", () => {
  it("needs a session", async () => {
    const t = setup();
    expect((await t.send("/api/security", undefined, { cookie: "" })).status).toBe(401);
    expect((await t.send("/api/security/totp/setup", { password: "correct horse" }, { cookie: "" })).status).toBe(401);
  });

  it("describes the state, the session's sign-in method included", async () => {
    const t = setup();
    const res = await t.send("/api/security");
    expect(await res.json()).toMatchObject({
      rpId: "pocket.example.dev",
      method: "password",
      require2fa: false,
      passwordLogin: "password",
      passkeys: [],
      totp: { enabled: false, recoveryCodesLeft: 0 },
    });
  });

  it("keeps the sign-in method when the rolling cookie is renewed", async () => {
    const t = setup();
    const old = signSession(loadConfig(env).sessionKey, Math.floor(Date.now() / 1000) - 2 * 86400, "passkey");
    const res = await t.send("/api/security", undefined, { cookie: `pp_session=${old}` });
    expect(((await res.json()) as { method: string }).method).toBe("passkey");
    expect(t.sessionOf(res)?.method).toBe("passkey");
  });

  it("asks for the password again before adding a factor, counting wrong ones", async () => {
    const t = setup();
    expect((await t.send("/api/security/totp/setup", { password: "nope" })).status).toBe(403);
    expect((await t.send("/api/security/passkeys/options", { password: "nope" }, { origin: "https://pocket.example.dev" })).status).toBe(403);
    for (let i = 0; i < 3; i++) await t.send("/api/security/totp/setup", { password: "nope" });
    expect((await t.send("/api/security/totp/setup", { password: "correct horse" })).status).toBe(429);
  });

  it("hands out passkey registration options for the request's own host name", async () => {
    const t = setup();
    const res = await t.send("/api/security/passkeys/options", { password: "correct horse" }, { origin: "https://pocket.example.dev" });
    expect(res.status).toBe(200);
    const options = (await res.json()) as { rp: { id: string }; user: { id: string }; authenticatorSelection: unknown };
    expect(options.rp.id).toBe("pocket.example.dev");
    expect(options.user.id).toBe(t.store.data.userId);
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const foreign = await t.send("/api/security/passkeys/options", { password: "correct horse" }, { origin: "https://evil.test" });
    expect(foreign.status).toBe(403); // the CSRF origin check stops it first
  });

  it("refuses passkey responses without a live challenge", async () => {
    const t = setup();
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: "made-up" })).toString("base64url");
    const res = await t.send("/api/auth/passkey/login", { response: { id: "x", response: { clientDataJSON } } }, { origin: "https://pocket.example.dev", cookie: "" });
    expect(res.status).toBe(401);
    const reg = await t.send("/api/security/passkeys", { response: { id: "x", response: { clientDataJSON } } }, { origin: "https://pocket.example.dev" });
    expect(reg.status).toBe(400);
  });

  it("enrols TOTP only with a right code, then asks for one at sign-in", async () => {
    const t = setup();
    const start = await t.send("/api/security/totp/setup", { password: "correct horse" });
    expect((await t.send("/api/security/totp/enable", { code: "000000" })).status).toBe(400);
    expect(t.store.data.totp).toBeNull();
    const { secret } = (await start.json()) as { secret: string };
    const code = totpCode(secret);
    const enable = await t.send("/api/security/totp/enable", { code });
    const { recoveryCodes } = (await enable.json()) as { recoveryCodes: string[] };
    expect(recoveryCodes).toHaveLength(10);
    expect(JSON.stringify(t.store.data)).not.toContain(recoveryCodes[0]!.replace(/-/g, ""));

    const step1 = await t.login({ password: "correct horse" });
    expect([step1.status, await step1.json(), step1.headers.get("set-cookie")]).toEqual([200, { ok: false, need: "totp" }, null]);
    // The code used to enrol cannot be used again.
    expect((await t.login({ password: "correct horse", code })).status).toBe(401);
    expect((await t.login({ password: "wrong password", code: "123456" })).status).toBe(401);
  });

  it("signs in with a recovery code once, and marks the session as two-factor", async () => {
    const t = setup();
    const { recoveryCodes } = await enrol(t);
    const code = recoveryCodes[3]!;
    const ok = await t.login({ password: "correct horse", code: code.toUpperCase() });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, recoveryCodesLeft: 9 });
    expect(t.sessionOf(ok)?.method).toBe("password+2fa");
    expect((await t.login({ password: "correct horse", code })).status).toBe(401);
  });

  it("turns TOTP off with the password, and new recovery codes replace the old", async () => {
    const t = setup();
    const { recoveryCodes } = await enrol(t);
    const fresh = await t.send("/api/security/totp/recovery-codes", { password: "correct horse" });
    const { recoveryCodes: next } = (await fresh.json()) as { recoveryCodes: string[] };
    expect(next).not.toContain(recoveryCodes[0]);
    expect((await t.login({ password: "correct horse", code: recoveryCodes[0] })).status).toBe(401);
    expect((await t.send("/api/security/totp/disable", { password: "nope" })).status).toBe(403);
    expect((await t.send("/api/security/totp/disable", { password: "correct horse" })).status).toBe(200);
    const plain = await t.login({ password: "correct horse" });
    expect([plain.status, t.sessionOf(plain)?.method]).toEqual([200, "password"]);
  });

  it("with AUTH_REQUIRE_2FA, refuses the password alone once a passkey exists", async () => {
    const store = AuthStore.memory();
    const t = setup({ AUTH_REQUIRE_2FA: "1" }, store);
    expect((await t.login({ password: "correct horse" })).status).toBe(200);
    store.data.passkeys.push({
      id: "cred",
      publicKey: "AA",
      counter: 0,
      transports: [],
      rpId: "other.example.dev",
      origin: "https://other.example.dev",
      name: "Phone",
      createdAt: 1,
      lastUsedAt: null,
      backedUp: false,
    });
    const refused = await t.login({ password: "correct horse" });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toMatch(/passkey/);
    // A wrong password still reads as a wrong password (and is counted), not as "refused".
    expect((await t.login({ password: "nope" })).status).toBe(401);
    expect((await t.send("/api/security")).status).toBe(200);
  });

  it("renames and removes passkeys without touching sessions", async () => {
    const store = AuthStore.memory();
    const t = setup({}, store);
    store.data.passkeys.push({
      id: "cred",
      publicKey: "AA",
      counter: 0,
      transports: [],
      rpId: "pocket.example.dev",
      origin: "https://pocket.example.dev",
      name: "Phone",
      createdAt: 1,
      lastUsedAt: null,
      backedUp: false,
    });
    expect((await t.send("/api/security/passkeys/cred/rename", { name: "  " })).status).toBe(400);
    expect((await t.send("/api/security/passkeys/cred/rename", { name: " Pixel\n 9 " })).status).toBe(200);
    expect(store.data.passkeys[0]!.name).toBe("Pixel 9");
    expect((await t.send("/api/security/passkeys/nope/delete", {})).status).toBe(404);
    expect((await t.send("/api/security/passkeys/cred/delete", { password: "correct horse" })).status).toBe(200);
    expect(store.data.passkeys).toEqual([]);
    expect((await t.send("/api/security")).status).toBe(200);
  });

  it("removes a passkey only after the password, or a verification in the last minutes", async () => {
    const store = AuthStore.memory();
    const t = setup({}, store);
    const add = (id: string) =>
      store.data.passkeys.push({ id, publicKey: "AA", counter: 0, transports: [], rpId: "pocket.example.dev", origin: "https://pocket.example.dev", name: id, createdAt: 1, lastUsedAt: null, backedUp: false });
    add("a");
    add("b");
    // The test cookie was never verified here (no sign-in on this server): the password is needed.
    expect((await t.send("/api/security/passkeys/a/delete", {})).status).toBe(403);
    expect((await t.send("/api/security/passkeys/a/delete", { password: "wrong" })).status).toBe(403);
    expect(store.data.passkeys.map((p) => p.id)).toEqual(["a", "b"]);
    expect((await t.send("/api/security/passkeys/a/delete", { password: "correct horse" })).status).toBe(200);
    expect(store.data.passkeys.map((p) => p.id)).toEqual(["b"]);
    // A session that just signed in has verified a factor: no password needed.
    const login = await t.login({ password: "correct horse" });
    const fresh = `pp_session=${readCookie(login.headers.get("set-cookie")!.split(";")[0], "pp_session")}`;
    expect((await t.send("/api/security/passkeys/b/delete", {}, { cookie: fresh })).status).toBe(200);
    expect(store.data.passkeys).toEqual([]);
  });

  it("with OIDC_ONLY, wants a recent verification where it would ask for the password", async () => {
    const store = AuthStore.memory();
    const t = setup({ APP_ALLOWED_HOSTS: "pocket.example.dev", OIDC_ISSUER: "https://idp.test", OIDC_CLIENT_ID: "x", OIDC_ALLOWED_GROUPS: "g", OIDC_ONLY: "1" }, store);
    store.data.passkeys.push({ id: "a", publicKey: "AA", counter: 0, transports: [], rpId: "pocket.example.dev", origin: "https://pocket.example.dev", name: "a", createdAt: 1, lastUsedAt: null, backedUp: false });
    for (const [path, body] of [
      ["/api/security/passkeys/a/delete", { password: "correct horse" }],
      ["/api/security/totp/setup", { password: "correct horse" }],
      ["/api/security/passkeys/options", { password: "correct horse" }],
    ] as const) {
      const res = await t.send(path, body);
      expect([path, res.status, await res.json()]).toEqual([path, 403, { message: "Verify it is you first", need: "verify" }]);
    }
    expect(store.data.passkeys).toHaveLength(1);
  });

  it("keeps a TOTP enrolment per session: a second tab does not replace the first one's secret", async () => {
    const t = setup();
    const a = `pp_session=${signSession(t.config.sessionKey, undefined, "password", "sidA")}`;
    const b = `pp_session=${signSession(t.config.sessionKey, undefined, "password", "sidB")}`;
    const setupA = (await (await t.send("/api/security/totp/setup", { password: "correct horse" }, { cookie: a })).json()) as { secret: string };
    const setupB = (await (await t.send("/api/security/totp/setup", { password: "correct horse" }, { cookie: b })).json()) as { secret: string };
    expect(setupA.secret).not.toBe(setupB.secret);
    // A's code does not finish B's enrolment, and each finishes with its own secret.
    expect((await t.send("/api/security/totp/enable", { code: totpCode(setupA.secret) }, { cookie: b })).status).toBe(400);
    const enabled = await t.send("/api/security/totp/enable", { code: totpCode(setupA.secret) }, { cookie: a });
    expect(enabled.status).toBe(200);
    expect(t.store.data.totp?.secret).toBe(setupA.secret);
    // TOTP is on now: B's pending enrolment is gone.
    expect((await t.send("/api/security/totp/enable", { code: totpCode(setupB.secret) }, { cookie: b })).status).toBe(409);
  });
});

describe("passkey sign-in options", () => {
  it("are limited per client address, so a flood gets 429 with Retry-After", async () => {
    const t = setup();
    const ask = () => t.send("/api/auth/passkey/options", {}, { cookie: "", origin: "https://pocket.example.dev" });
    for (let i = 0; i < PASSKEY_OPTIONS_PER_MINUTE; i++) expect((await ask()).status).toBe(200);
    const refused = await ask();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    // Asking for options is not a failed sign-in: the password still works.
    expect((await t.login({ password: "correct horse" })).status).toBe(200);
  });
});
