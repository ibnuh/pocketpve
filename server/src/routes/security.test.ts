import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { GRACE_S } from "../auth/sessions.ts";
import { createApp } from "../app.ts";
import { AuthStore } from "../auth/store.ts";
import { totpCode } from "../auth/totp.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { readCookie, signSession, verifySession } from "../session.ts";
import { PASSKEY_OPTIONS_PER_MINUTE, TOTP_FAILURES_MAX } from "../auth/kit.ts";
import { PASSKEY_ORIGIN, pveStub, softwarePasskey, TEST_ENV } from "../test-support.ts";

function setup(extra: Record<string, string> = {}, store = AuthStore.memory()) {
  const config = loadConfig({ ...TEST_ENV, ...extra });
  const pve: Pve = {
    request: async () => ({ status: 200, data: null }),
    ...pveStub("proxmox"),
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
    const old = signSession(loadConfig(TEST_ENV).sessionKey, Math.floor(Date.now() / 1000) - 2 * 86400, "passkey");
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

  it("keeps the enrolment when turning two-factor on cannot be saved", async () => {
    const t = setup();
    const res = await t.send("/api/security/totp/setup", { password: "correct horse" });
    const { secret } = (await res.json()) as { secret: string };
    const save = t.store.save;
    t.store.save = async () => {
      throw new Error("ENOSPC");
    };
    expect((await t.send("/api/security/totp/enable", { code: totpCode(secret) })).status).toBe(500);
    t.store.save = save;
    expect((await t.send("/api/security/totp/enable", { code: totpCode(secret) })).status).toBe(200);
  });

  it("does not accept a recovery code it cannot save as used", async () => {
    const t = setup();
    const { recoveryCodes } = await enrol(t);
    const save = t.store.save;
    t.store.save = async () => {
      throw new Error("ENOSPC");
    };
    const refused = await t.login({ password: "correct horse", code: recoveryCodes[0] });
    expect(refused.status).toBe(500);
    expect(((await refused.json()) as { message: string }).message).toMatch(/DATA_DIR/);
    expect(t.sessionOf(refused)).toBeNull();
    t.store.save = save;
    const both = await Promise.all([0, 0].map((i) => t.login({ password: "correct horse", code: recoveryCodes[i] })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("turns TOTP off with the password, and new recovery codes replace the old", async () => {
    const t = setup();
    const { recoveryCodes } = await enrol(t);
    const fresh = await t.send("/api/security/totp/recovery-codes", { password: "correct horse", code: recoveryCodes[8] });
    const { recoveryCodes: next } = (await fresh.json()) as { recoveryCodes: string[] };
    expect(next).not.toContain(recoveryCodes[0]);
    expect((await t.login({ password: "correct horse", code: recoveryCodes[0] })).status).toBe(401);
    expect((await t.send("/api/security/totp/disable", { password: "nope" })).status).toBe(403);
    expect((await t.send("/api/security/totp/disable", { password: "correct horse", code: next[1] })).status).toBe(200);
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

  const origin = "https://pocket.example.dev";
  const passkey = (id: string) => ({ id, publicKey: "AA", counter: 0, transports: [], rpId: "pocket.example.dev", origin, name: id, createdAt: 1, lastUsedAt: null, backedUp: false });
  const cookieOf = (res: Response) => `pp_session=${readCookie(res.headers.get("set-cookie")!.split(";")[0], "pp_session")}`;
  const changes = [
    ["/api/security/passkeys/options", {}],
    ["/api/security/passkeys/a/delete", {}],
    ["/api/security/totp/recovery-codes", {}],
    ["/api/security/totp/disable", {}],
  ] as const;

  it("with TOTP on, the password alone does not change the factors", async () => {
    const t = setup();
    const before = cookieOf(await t.login({ password: "correct horse" }));
    const { recoveryCodes } = await enrol(t);
    t.store.data.passkeys.push(passkey("a"));
    const data = structuredClone(t.store.data);
    // Neither the session nobody verified, nor one that gave the password before TOTP was on.
    for (const cookie of [undefined, before]) {
      for (const [path] of changes) {
        const res = await t.send(path, { password: "correct horse" }, { origin, ...(cookie ? { cookie } : {}) });
        expect([path, res.status, await res.json()]).toEqual([path, 403, { message: "Verify it is you first", need: "verify" }]);
      }
    }
    expect(t.store.data).toEqual(data);

    // A code in the request will do, and a wrong one is counted.
    const wrong = await t.send("/api/security/totp/disable", { password: "correct horse", code: "aaaa-aaaa-aaaa" });
    expect([wrong.status, await wrong.json()]).toEqual([403, { message: "Wrong code" }]);
    expect((await t.send("/api/security/passkeys/a/delete", { password: "correct horse", code: recoveryCodes[0] })).status).toBe(200);

    // The phone is lost: a recovery code signs in, and that session turns TOTP off.
    const lost = cookieOf(await t.login({ password: "correct horse", code: recoveryCodes[1] }));
    expect((await t.send("/api/security/totp/disable", {}, { cookie: lost })).status).toBe(403);
    expect((await t.send("/api/security/totp/disable", { password: "correct horse" }, { cookie: lost })).status).toBe(200);
    expect(t.store.data.totp).toBeNull();
  });

  it("limits wrong codes sent with a change like those at sign-in", async () => {
    const t = setup();
    await enrol(t);
    const body = { password: "correct horse", code: "aaaa-aaaa-aaaa" };
    for (let i = 0; i < 5; i++) expect((await t.send("/api/security/totp/disable", body)).status).toBe(403);
    expect((await t.send("/api/security/totp/disable", body)).status).toBe(429);
  });

  it("with AUTH_REQUIRE_2FA, /me offers the password only while it signs in or unlocks", async () => {
    const t = setup({ AUTH_REQUIRE_2FA: "1" });
    const res = await t.send("/api/lock/settings", { minutes: 5 });
    const cookie = `pp_session=${readCookie(res.headers.getSetCookie()[0]!.split(";")[0], "pp_session")}`;
    await t.send("/api/lock/lock", {}, { cookie });
    const offered = async () => {
      const out = (await (await t.send("/api/auth/me", undefined, { cookie: "" })).json()) as { login: { password: boolean } };
      const locked = (await (await t.send("/api/auth/me", undefined, { cookie })).json()) as { unlock: { password: boolean } };
      return [out.login.password, locked.unlock.password];
    };
    expect(await offered()).toEqual([true, true]);
    softwarePasskey(t.store);
    expect(await offered()).toEqual([false, false]);
    // With TOTP on, the password and a code sign in.
    t.store.data.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 1, lastCounter: null };
    expect(await offered()).toEqual([true, true]);
  });

  it("with AUTH_REQUIRE_2FA and a passkey, the password alone adds and removes nothing", async () => {
    const t = setup({ AUTH_REQUIRE_2FA: "1" });
    t.store.data.passkeys.push(passkey("a"));
    for (const [path] of [...changes, ["/api/security/totp/setup", {}] as const]) {
      const res = await t.send(path, { password: "correct horse" }, { origin });
      expect([path, res.status]).toEqual([path, 403]);
      expect(await res.json()).toMatchObject({ need: "verify" });
    }
    expect(t.store.data.passkeys).toHaveLength(1);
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

describe("ending sessions", () => {
  const origin = "https://pocket.example.dev";
  const cookieOf = (res: Response) => `pp_session=${readCookie(res.headers.getSetCookie().filter((l) => l.startsWith("pp_session=")).at(-1)!.split(";")[0], "pp_session")}`;
  const status = async (t: ReturnType<typeof setup>, cookie: string) => (await t.send("/api/security", undefined, { cookie })).status;
  const signedIn = async (t: ReturnType<typeof setup>) => cookieOf(await t.login({ password: "correct horse" }));

  it("refuses a copy of the cookie after sign-out, everywhere a session is asked for", async () => {
    const t = setup();
    const a = await signedIn(t);
    const b = await signedIn(t);
    expect((await t.send("/api/auth/logout", {}, { cookie: a, origin })).status).toBe(200);
    expect(await status(t, a)).toBe(401);
    expect(await (await t.send("/api/auth/me", undefined, { cookie: a })).json()).toMatchObject({ authenticated: false });
    expect((await t.send("/api/lock/settings", { minutes: 5 }, { cookie: a, origin })).status).toBe(401);
    expect(await status(t, b)).toBe(200);
  });

  it("is not locked out by a cookie of the same name sent first", async () => {
    const t = setup();
    const real = await signedIn(t);
    const gone = await signedIn(t);
    await t.send("/api/auth/logout", {}, { cookie: gone, origin });
    for (const planted of ["pp_session=junk", gone]) {
      expect(await status(t, `${planted}; ${real}`)).toBe(200);
    }
    // Sign-out ends the real one behind it too.
    await t.send("/api/auth/logout", {}, { cookie: `pp_session=junk; ${real}`, origin });
    expect(await status(t, real)).toBe(401);
  });

  it("signs out the other devices, and gives this one a new cookie", async () => {
    const t = setup();
    const here = await signedIn(t);
    const other = await signedIn(t);
    const out = (body: object, cookie: string) => t.send("/api/security/sign-out-others", body, { cookie, origin });
    expect((await out({}, here)).status).toBe(403);
    expect((await out({ password: "wrong" }, here)).status).toBe(403);
    expect(await status(t, other)).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The same second as the sign-ins.
      vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
      const res = await out({ password: "correct horse" }, here);
      expect(res.status).toBe(200);
      const fresh = cookieOf(res);
      expect(await status(t, other)).toBe(401);
      expect(await status(t, fresh)).toBe(200);
      // A request already on its way with the old cookie still passes, but gets no cookie.
      expect(await status(t, here)).toBe(200);
      expect((await t.send("/api/lock/settings", { minutes: 5 }, { cookie: here, origin })).status).toBe(401);
      // Signing in again right away works.
      expect(await status(t, await signedIn(t))).toBe(200);
      vi.setSystemTime(Date.now() + (GRACE_S + 1) * 1000);
      expect(await status(t, here)).toBe(401);
      expect(await status(t, fresh)).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a session that ends while it is used", () => {
  const origin = PASSKEY_ORIGIN;
  const stored = { id: "k1", publicKey: "x", counter: 0, transports: [], rpId: "pocket.example.dev", origin, name: "Phone", createdAt: 1, lastUsedAt: null, backedUp: false };

  it("changes nothing with a body that arrives after the session was signed out or locked", async () => {
    for (const [end, status] of [["/api/auth/logout", 401], ["/api/lock/lock", 423]] as const) {
      const t = setup();
      t.store.data.passkeys.push({ ...stored });
      const res = await t.login({ password: "correct horse" });
      let cookie = `pp_session=${readCookie(res.headers.get("set-cookie")!.split(";")[0], "pp_session")}`;
      const on = await t.send("/api/lock/settings", { minutes: 5 }, { cookie });
      cookie = `pp_session=${readCookie(on.headers.getSetCookie()[0]!.split(";")[0], "pp_session")}`;
      // The request is past the session check, and holds its body back.
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const held = t.app.request(
        new Request("http://pocket.example.dev/api/security/passkeys/k1/rename", {
          method: "POST",
          headers: { cookie, host: "pocket.example.dev", "x-requested-with": "pocketpve", "content-type": "application/json", "content-length": "15" },
          body: new ReadableStream({ start: (controller) => void (body = controller) }),
          duplex: "half",
        } as RequestInit),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect((await t.send(end, {}, { cookie, origin })).status).toBe(200);
      body.enqueue(new TextEncoder().encode('{"name":"Mine"}'));
      body.close();
      expect([(await held).status, t.store.data.passkeys[0]!.name]).toEqual([status, "Phone"]);
    }
  });

  it("the old cookie of the device that signed the others out reads for a moment, but changes nothing", async () => {
    const t = setup();
    t.store.data.passkeys.push({ ...stored });
    const res = await t.login({ password: "correct horse" });
    const old = `pp_session=${readCookie(res.headers.get("set-cookie")!.split(";")[0], "pp_session")}`;
    expect((await t.send("/api/security/sign-out-others", { password: "correct horse" }, { cookie: old, origin })).status).toBe(200);
    expect((await t.send("/api/security", undefined, { cookie: old })).status).toBe(200);
    // Verified a moment ago, so an agent token would need no password.
    const token = { name: "bot", scope: "read" };
    for (const [path, body] of [["/api/agents", token], ["/api/security/passkeys/k1/delete", {}]] as const)
      expect([path, (await t.send(path, body, { cookie: old, origin })).status]).toEqual([path, 409]);
    expect(t.store.data.passkeys).toHaveLength(1);
  });

  it("TOTP turned on by one device is not replaced by another that was finishing its own setup", async () => {
    const t = setup();
    const b = `pp_session=${signSession(t.config.sessionKey)}`;
    const begin = async (cookie?: string) => ((await (await t.send("/api/security/totp/setup", { password: "correct horse" }, cookie ? { cookie } : {})).json()) as { secret: string }).secret;
    const first = await begin();
    const enabling = t.send("/api/security/totp/enable", { code: totpCode(first) });
    const second = await begin(b);
    const late = await t.send("/api/security/totp/enable", { code: totpCode(second) }, { cookie: b });
    expect([(await enabling).status, late.status]).toEqual([200, 409]);
    expect(t.store.data.totp?.secret).toBe(first);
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

describe("wrong TOTP codes from many addresses", () => {
  it("stop all TOTP codes after a while, but not a recovery code", async () => {
    const t = setup();
    const { secret, recoveryCodes } = await enrol(t);
    const from = (n: number, code: string, password = "correct horse") =>
      t.app.request(
        "/api/auth/login",
        { method: "POST", headers: { "x-requested-with": "pocketpve", "content-type": "application/json" }, body: JSON.stringify({ password, code }) },
        { incoming: { headers: {}, socket: { remoteAddress: `192.0.2.${n}` } } as unknown as IncomingMessage },
      );
    const wrong = String((Number(totpCode(secret)) + 500_000) % 1_000_000).padStart(6, "0");
    // A wrong password costs nothing here: nobody without it can turn the codes off.
    for (let i = 1; i <= TOTP_FAILURES_MAX * 2; i++) expect((await from(i, wrong, "nope")).status).toBe(401);
    for (let i = 0; i < TOTP_FAILURES_MAX; i++) expect((await from(100 + i, wrong)).status).toBe(401);
    const refused = await from(200, wrong);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await refused.json()) as { message: string }).toMatchObject({ message: expect.stringMatching(/recovery code/) });
    expect((await from(201, totpCode(secret, Date.now() + 30_000))).status).toBe(429);
    expect((await from(202, recoveryCodes[0]!)).status).toBe(200);
  });
});

describe("passkey sign-in", () => {
  const origin = PASSKEY_ORIGIN;

  it("notes on unlock that the passkey has been backed up since", async () => {
    const t = setup();
    const answer = softwarePasskey(t.store);
    const headers = { cookie: "", origin };
    const challengeOf = async (res: Response) => ((await res.json()) as { challenge: string }).challenge;
    const login = await t.send("/api/auth/passkey/login", { response: answer(await challengeOf(await t.send("/api/auth/passkey/options", {}, headers))) }, headers);
    const signedIn = { cookie: login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "), origin };
    const challenge = await challengeOf(await t.send("/api/lock/passkey/options", {}, signedIn));
    // Flags: present, verified, eligible for backup, backed up.
    expect((await t.send("/api/lock/unlock", { response: answer(challenge, undefined, 0x1d) }, signedIn)).status).toBe(200);
    expect(t.store.data.passkeys[0]!.backedUp).toBe(true);
  });

  it("refuses a wrong signature and a user who was not verified, at sign-in and at unlock", async () => {
    const t = setup();
    const answer = softwarePasskey(t.store);
    const other = softwarePasskey(t.store);
    const id = t.store.data.passkeys[0]!.id;
    for (const [at, path, status, cookie] of [
      ["/api/auth/passkey/options", "/api/auth/passkey/login", 401, { cookie: "", origin }],
      ["/api/lock/passkey/options", "/api/lock/unlock", 403, { origin }],
    ] as const) {
      const challenge = async () => ((await (await t.send(at, {}, cookie)).json()) as { challenge: string }).challenge;
      // Signed by another key under this passkey's id; then signed rightly, without user verification.
      for (const response of [{ ...other(await challenge()), id, rawId: id }, answer(await challenge(), undefined, 0x01)]) {
        const refused = await t.send(path, { response }, cookie);
        expect(refused.status, path).toBe(status);
        expect(await refused.json()).toMatchObject({ message: "The passkey could not be verified" });
      }
      expect(t.store.data.passkeys[0]!.lastUsedAt).toBeNull();
      expect((await t.send(path, { response: answer(await challenge()) }, cookie)).status, path).toBe(200);
      expect(t.store.data.passkeys[0]!.lastUsedAt).not.toBeNull();
      t.store.data.passkeys[0]!.lastUsedAt = null;
    }
  });

  it("works once, however many challenges were asked for since", async () => {
    const t = setup();
    const answer = softwarePasskey(t.store);
    const headers = { cookie: "", origin };
    const options = (await (await t.send("/api/auth/passkey/options", {}, headers)).json()) as { challenge: string };
    for (let i = 0; i < 5; i++) await t.send("/api/auth/passkey/options", {}, headers);
    const response = answer(options.challenge);
    const ok = await t.send("/api/auth/passkey/login", { response }, headers);
    expect(ok.status).toBe(200);
    expect(t.sessionOf(ok)?.method).toBe("passkey");
    expect((await t.send("/api/auth/passkey/login", { response }, headers)).status).toBe(401);
    // A challenge nobody issued, signed just as well.
    const own = answer(randomBytes(72).toString("base64url"));
    expect((await t.send("/api/auth/passkey/login", { response: own }, headers)).status).toBe(401);
  });
});

describe("how long the OIDC provider's word about a user counts", () => {
  const owner = { sub: "user-1", groups: [] };
  const DAY = 86_400;
  const nowS = () => Math.floor(Date.now() / 1000);
  const oidc = () => setup({ OIDC_ISSUER: "https://id.example.lan", OIDC_CLIENT_ID: "pp", OIDC_ALLOWED_SUBJECTS: "user-1", APP_ALLOWED_HOSTS: "pocket.example.dev" });
  const cookie = (t: ReturnType<typeof setup>, iat: number, extra: { owner?: typeof owner; ownerAt?: number }) =>
    `pp_session=${signSession(t.config.sessionKey, iat, "oidc", "sid-1", extra)}`;
  const get = (t: ReturnType<typeof setup>, c: string) => t.send("/api/security", undefined, { cookie: c });
  const maxAge = (res: Response) => Number(/Max-Age=(\d+)/.exec(res.headers.get("set-cookie") ?? "")?.[1]);

  it("ends a session with an owner 30 days after it, however much it is used", async () => {
    const t = oidc();
    const vouched = nowS() - 29 * DAY;
    const c = cookie(t, nowS() - 2 * DAY, { owner, ownerAt: vouched });
    const res = await get(t, c);
    expect(res.status).toBe(200);
    // Renewed, but no further than the limit.
    expect(t.sessionOf(res)).toMatchObject({ ownerAt: vouched, exp: vouched + 30 * DAY });
    expect(maxAge(res)).toBeLessThanOrEqual(DAY);
    expect((await get(t, cookie(t, nowS(), { owner, ownerAt: nowS() - 30 * DAY }))).status).toBe(401);
  });

  it("refuses a cookie with an owner and no time from the provider", async () => {
    const t = oidc();
    expect((await get(t, cookie(t, nowS(), { owner }))).status).toBe(401);
  });

  it("leaves alone a password session, and a server without OIDC", async () => {
    const t = oidc();
    expect(t.sessionOf(await get(t, cookie(t, nowS() - 2 * DAY, {})))!.exp).toBeGreaterThan(nowS() + 29 * DAY);
    const plain = setup();
    const res = await get(plain, cookie(plain, nowS() - 2 * DAY, { owner, ownerAt: nowS() - 40 * DAY }));
    expect(res.status).toBe(200);
    expect(maxAge(res)).toBe(30 * DAY);
  });
});
