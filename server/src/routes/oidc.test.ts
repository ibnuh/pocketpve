import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActivityLog } from "../activity/log.ts";
import type { ActivityInput } from "../activity/types.ts";
import { createApp } from "../app.ts";
import { AppLock } from "../auth/applock.ts";
import { AuthStore } from "../auth/store.ts";
import { MockProvider } from "../auth/oidc-mock.ts";
import { ANY_AGE_S, TX_COOKIE, accessRefusal, passkeyOwnerRefusal, signTx, verifyTx } from "../auth/oidc.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { COOKIE_NAME, LOCK_COOKIE, OIDC_VOUCH_TTL_S, readCookie, signLockCookie, signSession, verifyLockCookie, verifySession } from "../session.ts";

const HOST = "pp.test";
const base = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse battery",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
  APP_ALLOWED_HOSTS: HOST,
};

let provider: MockProvider;
beforeAll(async () => {
  provider = await MockProvider.start();
});
afterAll(() => provider.close());
afterEach(() => {
  provider.tamper = {};
  provider.clientSecret = "mock-secret";
  provider.user = { sub: "user-1", email: "alice@example.test", email_verified: true, preferred_username: "alice", groups: ["pve-admins"] };
  vi.useRealTimers();
});

const oidcEnv = (extra: Record<string, string> = {}) => ({
  ...base,
  OIDC_ISSUER: provider.issuer,
  OIDC_CLIENT_ID: provider.clientId,
  OIDC_CLIENT_SECRET: "mock-secret",
  OIDC_ALLOWED_EMAILS: "alice@example.test",
  ...extra,
});

function setup(env: Record<string, string>, lock = new AppLock(), auth = AuthStore.memory()) {
  const config = loadConfig(env);
  const events: ActivityInput[] = [];
  const pve: Pve = {
    request: async () => ({ status: 200, data: [] }),
    websocket: () => {
      throw new Error("not used");
    },
    localNode: async () => "proxmox",
    close: async () => {},
  };
  const app = createApp({
    config,
    hosts: createHostRegistry(
      config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(1), invalidate: () => {} } })),
    ),
    vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
    distDir: "/nonexistent",
    activity: { record: (e: ActivityInput) => void events.push(e) } as unknown as ActivityLog,
    lock,
    auth,
  });
  const get = (path: string, cookie = "") => app.request(path, { headers: { host: HOST, cookie, "user-agent": "Mozilla/5.0 (iPhone)" } });
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, {
      method: "POST",
      headers: { host: HOST, origin: `http://${HOST}`, cookie, "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { app, config, events, get, post, lock, auth };
}

const cookieOf = (res: Response, name: string) => {
  for (const line of res.headers.getSetCookie()) {
    const value = readCookie(line.split(";")[0], name);
    if (value) return value;
  }
  return undefined;
};

/** The whole browser round trip: start, the provider's authorize, the callback. */
async function flow(s: ReturnType<typeof setup>, { cookie = "", purpose = "", meanwhile = async () => {} } = {}) {
  const start = await s.get(`/api/auth/oidc/start${purpose ? `?purpose=${purpose}` : ""}`, cookie);
  expect(start.status).toBe(302);
  const tx = cookieOf(start, TX_COOKIE);
  expect(start.headers.get("set-cookie")).toMatch(/pp_oidc=.*SameSite=Lax/);
  const authorize = new URL(start.headers.get("location")!);
  expect(authorize.origin).toBe(provider.issuer);
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("redirect_uri")).toBe(`http://${HOST}/api/auth/oidc/callback`);
  await meanwhile();
  const approved = await fetch(authorize, { redirect: "manual" });
  const back = new URL(approved.headers.get("location")!);
  // Only the transaction cookie: after a login form on the provider's site, the browser
  // withholds the SameSite=Strict session cookie on the way back.
  const callback = await s.get(`${back.pathname}${back.search}`, `${TX_COOKIE}=${tx}`);
  expect(callback.status).toBe(303);
  const session = cookieOf(callback, COOKIE_NAME);
  return { authorize, location: callback.headers.get("location"), session, sessionData: verifySession(s.config.sessionKey, session) };
}

describe("OIDC config", () => {
  it("refuses an open OIDC, with no access rule", () => {
    expect(() => loadConfig({ ...base, OIDC_ISSUER: "https://idp.test", OIDC_CLIENT_ID: "x" })).toThrow(/at least one of OIDC_ALLOWED_SUBJECTS/);
  });
  it("wants https, a client id, and a redirect URI or allowed hosts", () => {
    expect(() => loadConfig({ ...base, OIDC_ISSUER: "http://idp.test", OIDC_CLIENT_ID: "x", OIDC_ALLOWED_GROUPS: "g" })).toThrow(/OIDC_ISSUER must be an https/);
    expect(() => loadConfig({ ...base, OIDC_ISSUER: "https://idp.test", OIDC_ALLOWED_GROUPS: "g" })).toThrow(/OIDC_CLIENT_ID is required/);
    expect(() => loadConfig({ ...base, APP_ALLOWED_HOSTS: "", OIDC_ISSUER: "https://idp.test", OIDC_CLIENT_ID: "x", OIDC_ALLOWED_GROUPS: "g" })).toThrow(/OIDC_REDIRECT_URI, or APP_ALLOWED_HOSTS/);
    expect(() => loadConfig({ ...base, OIDC_ISSUER: "https://idp.test", OIDC_CLIENT_ID: "x", OIDC_ALLOWED_GROUPS: "g", OIDC_REDIRECT_URI: "https://pp.test/callback" })).toThrow(/must end in \/api\/auth\/oidc\/callback/);
  });
  it("needs OIDC for OIDC_ONLY, and reads the defaults", () => {
    expect(() => loadConfig({ ...base, OIDC_ONLY: "1" })).toThrow(/OIDC_ONLY=1 needs OIDC_ISSUER/);
    const c = loadConfig({ ...base, OIDC_ISSUER: "https://auth.example.dev/application/o/pocketpve/", OIDC_CLIENT_ID: "x", OIDC_ALLOWED_EMAILS: "Alice@Example.dev" });
    expect(c.oidc).toMatchObject({ scopes: "openid profile email", name: "auth.example.dev", groupsClaim: "groups", allowedEmails: ["alice@example.dev"], clientSecret: null });
  });
});

describe("access rules", () => {
  const user = { sub: "s1", email: "a@x.test", emailVerified: true, groups: ["ops"] };
  const rules = { allowedSubjects: [] as string[], allowedEmails: [] as string[], allowedGroups: [] as string[] };
  it("lets a user in on any one matching rule", () => {
    expect(accessRefusal({ ...rules, allowedSubjects: ["s1"] }, user)).toBeNull();
    expect(accessRefusal({ ...rules, allowedEmails: ["a@x.test"] }, { ...user, email: "A@X.test" })).toBeNull();
    expect(accessRefusal({ ...rules, allowedGroups: ["ops"] }, user)).toBeNull();
    expect(accessRefusal({ ...rules, allowedGroups: ["admins"], allowedSubjects: ["other"] }, user)).not.toBeNull();
  });
  it("matches an e-mail only when the provider verified it", () => {
    expect(accessRefusal({ ...rules, allowedEmails: ["a@x.test"] }, { ...user, emailVerified: false })).not.toBeNull();
  });
});

describe("OIDC transaction cookie", () => {
  it("cannot pass as a session cookie, nor a session cookie as it", () => {
    const key = "k".repeat(64);
    const tx = signTx(key, { state: "s", nonce: "n", verifier: "v", redirectUri: "http://pp.test/x", purpose: "signin", iat: Math.floor(Date.now() / 1000) });
    expect(verifyTx(key, tx)?.state).toBe("s");
    expect(verifySession(key, tx)).toBeNull();
    expect(verifyTx(key, signSession(key))).toBeNull();
    expect(verifyTx(key, tx, Math.floor(Date.now() / 1000) + 11 * 60)).toBeNull();
  });
});

describe("OIDC sign-in", () => {
  it("signs in with a session that records oidc and the user, and logs who it was", async () => {
    const s = setup(oidcEnv());
    const me0 = await (await s.get("/api/auth/me")).json();
    expect(me0).toEqual({ authenticated: false, login: { password: true, oidc: { name: "127.0.0.1" } } });
    const r = await flow(s);
    expect(r.authorize.searchParams.get("nonce")).toBeTruthy();
    expect(r.authorize.searchParams.get("state")).toBeTruthy();
    expect(r.location).toBe("/");
    expect(r.sessionData).toMatchObject({ method: "oidc", sub: "user-1", email: "alice@example.test" });
    const me = await (await s.get("/api/auth/me", `${COOKIE_NAME}=${r.session}`)).json();
    expect(me).toMatchObject({ authenticated: true, session: { method: "oidc", user: "alice@example.test" } });
    expect(s.events.at(-1)).toMatchObject({ kind: "auth", action: "signin", ok: true, fields: { method: "oidc", user: "alice@example.test" } });
    expect(s.events.at(-1)?.session).toBeTruthy();
  });

  it("asks userinfo when the ID token lacks the claims a rule needs", async () => {
    provider.tamper = { omit: ["email", "email_verified", "groups"] };
    const s = setup(oidcEnv({ OIDC_ALLOWED_EMAILS: "", OIDC_ALLOWED_GROUPS: "pve-admins" }));
    const before = provider.log.filter((l) => l.endsWith("/userinfo")).length;
    const r = await flow(s);
    expect(r.location).toBe("/");
    expect(provider.log.filter((l) => l.endsWith("/userinfo")).length).toBe(before + 1);
  });

  it("works as a public client with PKCE only", async () => {
    provider.clientSecret = null;
    const s = setup(oidcEnv({ OIDC_CLIENT_SECRET: "" }));
    expect((await flow(s)).location).toBe("/");
  });

  it("refuses a token for another audience", async () => {
    provider.tamper = { aud: "someone-else" };
    const r = await flow(setup(oidcEnv()));
    expect(r.location).toBe("/?oidc_error=failed");
    expect(r.session).toBeUndefined();
  });

  it("refuses a bad nonce", async () => {
    provider.tamper = { nonce: "not-the-one" };
    const r = await flow(setup(oidcEnv()));
    expect(r.location).toBe("/?oidc_error=failed");
    expect(r.session).toBeUndefined();
  });

  it("refuses an expired token, and one issued by another issuer", async () => {
    provider.tamper = { expIn: -120 };
    expect((await flow(setup(oidcEnv()))).location).toBe("/?oidc_error=failed");
    provider.tamper = { iss: "https://evil.test" };
    expect((await flow(setup(oidcEnv()))).location).toBe("/?oidc_error=failed");
  });

  it("refuses a token signed by a key that is not the provider's", async () => {
    provider.tamper = { foreignKey: true };
    const r = await flow(setup(oidcEnv()));
    expect(r.location).toBe("/?oidc_error=failed");
  });

  it("refuses a user no rule allows, and an unverified e-mail, and logs the refusal", async () => {
    provider.user = { sub: "user-2", email: "mallory@example.test", email_verified: true };
    const s = setup(oidcEnv());
    const r = await flow(s);
    expect(r.location).toBe("/?oidc_error=denied");
    expect(r.session).toBeUndefined();
    expect(s.events.at(-1)).toMatchObject({ action: "signin", ok: false, fields: { method: "oidc", user: "mallory@example.test" } });
    provider.user = { sub: "user-3", email: "alice@example.test", email_verified: false };
    expect((await flow(s)).location).toBe("/?oidc_error=denied");
  });

  it("refuses a callback without its transaction cookie or with another state", async () => {
    const s = setup(oidcEnv());
    const start = await s.get("/api/auth/oidc/start");
    const approved = await fetch(start.headers.get("location")!, { redirect: "manual" });
    const back = new URL(approved.headers.get("location")!);
    const res = await s.get(`${back.pathname}${back.search}`);
    expect(res.headers.get("location")).toBe("/?oidc_error=expired");
    const tx = cookieOf(start, TX_COOKIE)!;
    back.searchParams.set("state", "forged");
    const forged = await s.get(`${back.pathname}${back.search}`, `${TX_COOKIE}=${tx}`);
    expect(forged.headers.get("location")).toBe("/?oidc_error=expired");
  });

  it("records no callback without a transaction, and keeps the provider's error on one console line", async () => {
    const s = setup(oidcEnv());
    expect((await s.get("/api/auth/oidc/callback?state=x&error=y")).status).toBe(303);
    expect(s.events).toEqual([]);
    const start = await s.get("/api/auth/oidc/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await s.get(`/api/auth/oidc/callback?state=${state}&error=a%0Aforged%1B%5B2J`, `${TX_COOKIE}=${cookieOf(start, TX_COOKIE)}`);
      for (const [line] of warn.mock.calls) expect(String(line)).not.toMatch(/[\x00-\x1f]/);
      expect(warn.mock.calls.some(([line]) => String(line).includes("a forged [2J"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(s.events).toHaveLength(1);
  });

  it("follows a JWKS rotation once the cached key set is a minute old", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const s = setup(oidcEnv());
    expect((await flow(s)).location).toBe("/");
    const fetched = () => provider.log.filter((l) => l === "GET /jwks").length;
    const first = fetched();
    await provider.rotate();
    // A fresh cache is not fetched again for every unknown kid (that would let anyone make
    // us hammer the provider), so right after the switch the new key is not known yet.
    expect((await flow(s)).location).toBe("/?oidc_error=failed");
    vi.setSystemTime(Date.now() + 61_000);
    expect((await flow(s)).location).toBe("/");
    expect(fetched()).toBe(first + 1);
    // A graceful rotation (new key published next to the old) keeps working as well.
    await provider.rotate(true);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await flow(s)).location).toBe("/");
  });

  it("turns password sign-in off with OIDC_ONLY", async () => {
    const s = setup(oidcEnv({ OIDC_ONLY: "1" }));
    const res = await s.post("/api/auth/login", { password: base.APP_PASSWORD });
    expect(res.status).toBe(403);
    expect(await (await s.get("/api/auth/me")).json()).toMatchObject({ login: { password: false } });
  });

  it("redirects a start on another address to the one OIDC_REDIRECT_URI names", async () => {
    const s = setup(oidcEnv({ APP_ALLOWED_HOSTS: `${HOST},other.test`, OIDC_REDIRECT_URI: "https://other.test/api/auth/oidc/callback" }));
    const res = await s.get("/api/auth/oidc/start");
    expect(res.headers.get("location")).toBe("https://other.test/api/auth/oidc/start");
  });
});

describe("OIDC sign-in on a locked device", () => {
  it("asks for a fresh login and keeps the lock, so the provider's SSO session is no way around it", async () => {
    const s = setup(oidcEnv());
    const first = await flow(s);
    let cookie = `${COOKIE_NAME}=${first.session}`;
    const on = await s.post("/api/lock/settings", { minutes: 5 }, cookie);
    cookie = `${COOKIE_NAME}=${cookieOf(on, COOKIE_NAME)}`;
    await s.post("/api/lock/lock", {}, cookie);
    provider.tamper = { authTimeIn: -600 };
    expect((await flow(s, { cookie })).location).toBe("/?oidc_error=failed");
    provider.tamper = {};
    const again = await flow(s, { cookie });
    expect(again.authorize.searchParams.get("max_age")).toBe("0");
    expect(again.sessionData?.lock).toBe(5);
  });
});

describe("OIDC sign-in started from another site on a locked device", () => {
  // The browser leaves the SameSite=Strict session cookie out of such a navigation: only the Lax pp_lock comes.
  it("asks for a fresh login and keeps the lock, without the device ever signing out", async () => {
    const s = setup(oidcEnv());
    const cookie = `${COOKIE_NAME}=${(await flow(s)).session}`;
    const on = await s.post("/api/lock/settings", { minutes: 5 }, cookie);
    const ppLock = `${LOCK_COOKIE}=${cookieOf(on, LOCK_COOKIE)}`;
    await s.post("/api/lock/lock", {}, `${COOKIE_NAME}=${cookieOf(on, COOKIE_NAME)}`);
    provider.tamper = { authTimeIn: -600 }; // the provider's own session, signed in a while ago
    expect((await flow(s, { cookie: ppLock })).location).toBe("/?oidc_error=failed");
    provider.tamper = {};
    const again = await flow(s, { cookie: ppLock });
    expect(again.authorize.searchParams.get("prompt")).toBe("login");
    expect(again.sessionData?.lock).toBe(5);
  });
});

describe("OIDC sign-in from a locked device whose cookies were deleted", () => {
  it("asks for a fresh login while any device has the lock on", async () => {
    const s = setup(oidcEnv());
    const cookie = `${COOKIE_NAME}=${(await flow(s)).session}`;
    expect((await flow(s)).authorize.searchParams.get("prompt")).toBeNull();
    const on = await s.post("/api/lock/settings", { minutes: 5 }, cookie);
    const locked = `${COOKIE_NAME}=${cookieOf(on, COOKIE_NAME)}`;
    provider.tamper = { authTimeIn: -600 };
    expect((await flow(s)).location).toBe("/?oidc_error=failed");
    provider.tamper = {};
    expect((await flow(s)).authorize.searchParams.get("prompt")).toBe("login");
    expect((await s.post("/api/lock/settings", { minutes: 0 }, locked)).status).toBe(200);
    expect((await flow(s)).authorize.searchParams.get("prompt")).toBeNull();
  });
});

describe("OIDC sign-in started before the app lock was turned on", () => {
  it("starts over unless the login at the provider is recent", async () => {
    const s = setup(oidcEnv());
    const cookie = `${COOKIE_NAME}=${(await flow(s)).session}`;
    const meanwhile = async () => void (await s.post("/api/lock/settings", { minutes: 5 }, cookie));
    const off = () => s.post("/api/lock/settings", { minutes: 0 }, cookie);
    provider.tamper = { authTimeIn: -600 };
    const old = await flow(s, { meanwhile });
    expect(old.location).toBe("/?oidc_error=expired");
    expect(old.session).toBeUndefined();
    await off();
    provider.tamper = { omit: ["auth_time"] };
    expect((await flow(s, { meanwhile })).location).toBe("/?oidc_error=expired");
    await off();
    provider.tamper = { authTimeIn: -60 };
    expect((await flow(s, { meanwhile })).location).toBe("/");
  });
});

describe("OIDC sign-in after signing out of a locked device", () => {
  it("still asks for a fresh login and keeps the lock: signing out is no way around it", async () => {
    const s = setup(oidcEnv());
    const first = await flow(s);
    let cookie = `${COOKIE_NAME}=${first.session}`;
    const on = await s.post("/api/lock/settings", { minutes: 5 }, cookie);
    cookie = `${COOKIE_NAME}=${cookieOf(on, COOKIE_NAME)}`;
    expect((await s.post("/api/lock/lock", {}, cookie)).status).toBe(200);
    const out = await s.post("/api/auth/logout", {}, cookie);
    expect(out.status).toBe(200);
    expect(cookieOf(out, COOKIE_NAME)).toBeUndefined(); // cleared (empty value)
    const lockLine = out.headers.getSetCookie().find((l) => l.startsWith(`${LOCK_COOKIE}=`))!;
    expect(lockLine).toMatch(/HttpOnly/);
    expect(lockLine).toMatch(/SameSite=Lax/);
    expect(lockLine).toMatch(/Path=\/api\/auth/);
    const ppLock = `${LOCK_COOKIE}=${cookieOf(out, LOCK_COOKIE)}`;

    // The browser now has no session, only pp_lock.
    const start = await s.get("/api/auth/oidc/start", ppLock);
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.searchParams.get("prompt")).toBe("login");
    expect(authorize.searchParams.get("max_age")).toBe("0");
    const tx = cookieOf(start, TX_COOKIE)!;
    expect(verifyTx(s.config.sessionKey, tx)).toMatchObject({ fresh: true, lock: 5 });
    const approved = await fetch(authorize, { redirect: "manual" });
    const back = new URL(approved.headers.get("location")!);
    // pp_lock is Lax on /api/auth, so it comes back with the provider's redirect.
    const callback = await s.get(`${back.pathname}${back.search}`, `${TX_COOKIE}=${tx}; ${ppLock}`);
    expect(callback.headers.get("location")).toBe("/");
    expect(verifySession(s.config.sessionKey, cookieOf(callback, COOKIE_NAME))?.lock).toBe(5);
    expect(verifyLockCookie(s.config.sessionKey, cookieOf(callback, LOCK_COOKIE))?.lock).toBe(5); // and stays for the next time
  });

  it("ignores a forged or foreign pp_lock", async () => {
    const s = setup(oidcEnv());
    for (const value of ["x.y", signLockCookie("another key".repeat(4), 5), signSession(s.config.sessionKey)]) {
      const start = await s.get("/api/auth/oidc/start", `${LOCK_COOKIE}=${value}`);
      const authorize = new URL(start.headers.get("location")!);
      expect(authorize.searchParams.get("prompt")).toBeNull();
      expect(verifyTx(s.config.sessionKey, cookieOf(start, TX_COOKIE))?.lock).toBeUndefined();
    }
  });
});

describe("OIDC unlock", () => {
  async function lockedOidcSession(s: ReturnType<typeof setup>) {
    const r = await flow(s);
    let cookie = `${COOKIE_NAME}=${r.session}`;
    const on = await s.post("/api/lock/settings", { minutes: 5 }, cookie);
    cookie = `${COOKIE_NAME}=${cookieOf(on, COOKIE_NAME)}`;
    expect((await s.post("/api/lock/lock", {}, cookie)).status).toBe(200);
    expect((await s.get("/api/overview", cookie)).status).toBe(423);
    return cookie;
  }

  it("unlocks the same session after a fresh login at the provider", async () => {
    const s = setup(oidcEnv());
    const cookie = await lockedOidcSession(s);
    const me = (await (await s.get("/api/auth/me", cookie)).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ locked: true, unlock: { oidc: { name: "127.0.0.1" }, password: true } });
    expect(me.hosts).toBeUndefined();
    const r = await flow(s, { cookie, purpose: "unlock" });
    expect(r.authorize.searchParams.get("max_age")).toBe("0");
    expect(r.authorize.searchParams.get("prompt")).toBe("login");
    expect(r.location).toBe("/");
    expect(r.session).toBeUndefined();
    expect((await s.get("/api/auth/me", cookie)).status).toBe(200);
    expect(await (await s.get("/api/auth/me", cookie)).json()).toMatchObject({ locked: false });
    expect(s.events.at(-1)).toMatchObject({ action: "unlock", ok: true, fields: { method: "oidc" } });
  });

  it("refuses an old provider login, and another account", async () => {
    const s = setup(oidcEnv({ OIDC_ALLOWED_GROUPS: "pve-admins" }));
    const cookie = await lockedOidcSession(s);
    provider.tamper = { authTimeIn: -600 };
    expect((await flow(s, { cookie, purpose: "unlock" })).location).toBe("/?oidc_error=failed");
    provider.tamper = {};
    provider.user = { sub: "user-9", email: "bob@example.test", email_verified: true, groups: ["pve-admins"] };
    expect((await flow(s, { cookie, purpose: "unlock" })).location).toBe("/?oidc_error=denied");
    expect(await (await s.get("/api/auth/me", cookie)).json()).toMatchObject({ locked: true });
  });
});

describe("sessions follow the sign-in settings", () => {
  const key = (env: Record<string, string>) => loadConfig(env).sessionKey;

  it("keeps the key of a password-only install", () => {
    const old = createHmac("sha256", base.SESSION_SECRET).update(`pocketpve-session\0${base.APP_PASSWORD}`).digest("hex");
    expect(key(base)).toBe(old);
    expect(key({ ...base, AUTH_REQUIRE_2FA: "0", OIDC_ONLY: "" })).toBe(old);
  });

  it("changes it with every rule, and not with the order of a list", () => {
    const env = oidcEnv({ OIDC_ALLOWED_GROUPS: "a,b", OIDC_ALLOWED_SUBJECTS: "s1,s2" });
    expect(key({ ...env, OIDC_ALLOWED_GROUPS: "b,a,a", OIDC_ALLOWED_SUBJECTS: "s2,s1" })).toBe(key(env));
    const changed: Record<string, string>[] = [
      { OIDC_ISSUER: "https://other.test" },
      { OIDC_CLIENT_ID: "other" },
      { OIDC_ALLOWED_SUBJECTS: "s1" },
      { OIDC_ALLOWED_EMAILS: "bob@example.test" },
      { OIDC_ALLOWED_GROUPS: "a" },
      { OIDC_GROUPS_CLAIM: "roles" },
      { OIDC_ONLY: "1" },
      { AUTH_REQUIRE_2FA: "1" },
    ];
    const keys = [base, env, ...changed.map((c) => ({ ...env, ...c })), { ...base, AUTH_REQUIRE_2FA: "1" }].map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ends the session of someone taken off the rules", async () => {
    const cookie = `${COOKIE_NAME}=${(await flow(setup(oidcEnv()))).session}`;
    const after = setup(oidcEnv({ OIDC_ALLOWED_EMAILS: "bob@example.test" }));
    expect((await after.get("/api/overview", cookie)).status).toBe(401);
  });
});

describe("a fresh check through OIDC", () => {
  const sidOf = (r: Awaited<ReturnType<typeof flow>>) => r.sessionData!.sid;

  it("counts a sign-in only when the login at the provider is recent", async () => {
    const s = setup(oidcEnv());
    provider.tamper = { authTimeIn: -600 };
    const old = await flow(s);
    expect(old.authorize.searchParams.get("max_age")).toBe(String(ANY_AGE_S));
    expect(old.location).toBe("/");
    expect(s.lock.recentlyVerified(sidOf(old))).toBe(false);
    provider.tamper = { authTimeIn: -60 };
    expect(s.lock.recentlyVerified(sidOf(await flow(s)))).toBe(true);
    provider.tamper = { omit: ["auth_time"] }; // a provider that never says
    expect(s.lock.recentlyVerified(sidOf(await flow(s)))).toBe(true);
  });

  it("verifies a session without an app lock on purpose=unlock", async () => {
    const s = setup(oidcEnv());
    provider.tamper = { authTimeIn: -600 };
    const r = await flow(s);
    provider.tamper = {};
    const again = await flow(s, { cookie: `${COOKIE_NAME}=${r.session}`, purpose: "unlock" });
    expect(again.authorize.searchParams.get("max_age")).toBe("0");
    expect(again.location).toBe("/");
    expect(s.lock.recentlyVerified(sidOf(r))).toBe(true);
  });
});

describe("a passkey added by an OIDC user", () => {
  const owner = { sub: "user-1", email: "alice@example.test", groups: ["pve-admins"] };
  const origin = "https://pocket.example.dev";

  /** A stored passkey with a software key, and its answer to a challenge. */
  function authenticator(store: AuthStore, extra: { owner?: typeof owner; createdAt?: number; ownerConfirmedAt?: number }) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const xy = (v: string) => Buffer.from(v, "base64url");
    // COSE: kty EC2, alg ES256, crv P-256, x, y.
    const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), xy(jwk.x!), Buffer.from("225820", "hex"), xy(jwk.y!)]);
    const id = randomBytes(16).toString("base64url");
    store.data.passkeys.push({ id, publicKey: cose.toString("base64url"), counter: 0, transports: [], rpId: "pocket.example.dev", origin, name: "key", createdAt: Date.now(), lastUsedAt: null, backedUp: false, ...extra });
    return (challenge: string, at = origin) => {
      const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: at }));
      // rpIdHash, flags (present and verified), counter 0.
      const data = Buffer.concat([createHash("sha256").update("pocket.example.dev").digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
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

  const app = (extra: Record<string, string>) => {
    const store = AuthStore.memory();
    const s = setup(oidcEnv({ APP_ALLOWED_HOSTS: "pocket.example.dev", ...extra }), new AppLock(), store);
    const send = (path: string, body: unknown, cookie = "", at = origin) =>
      s.app.request(path, {
        method: "POST",
        headers: { host: new URL(at).host, origin: at, cookie, "x-requested-with": "pocketpve", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const signIn = async (answer: ReturnType<typeof authenticator>, at = origin) => {
      const { challenge } = (await (await send("/api/auth/passkey/options", {}, "", at)).json()) as { challenge: string };
      return send("/api/auth/passkey/login", { response: answer(challenge, at) }, "", at);
    };
    const unlock = async (answer: ReturnType<typeof authenticator>, cookie: string, at = origin) => {
      const { challenge } = (await (await send("/api/lock/passkey/options", {}, cookie, at)).json()) as { challenge: string };
      return send("/api/lock/unlock", { response: answer(challenge, at) }, cookie, at);
    };
    const session = `${COOKIE_NAME}=${signSession(s.config.sessionKey)}`;
    return { ...s, store, signIn, unlock, session };
  };

  it("signs in and unlocks while the rules allow its owner, and passes the owner on", async () => {
    const t = app({});
    const answer = authenticator(t.store, { owner });
    const res = await t.signIn(answer);
    expect(res.status).toBe(200);
    expect(verifySession(t.config.sessionKey, cookieOf(res, COOKIE_NAME))?.owner).toEqual(owner);
    expect((await t.unlock(answer, t.session)).status).toBe(200);
  });

  it("is refused on another port of its host name, unless APP_ALLOWED_HOSTS names it", async () => {
    const other = `${origin}:8443`;
    const t = app({});
    const answer = authenticator(t.store, { owner });
    const res = await t.signIn(answer, other);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toMatch(/APP_ALLOWED_HOSTS on the server has to name pocket\.example\.dev:8443, next to every other address/);
    expect((await t.unlock(answer, t.session, other)).status).toBe(403);
    const listed = app({ APP_ALLOWED_HOSTS: "pocket.example.dev,pocket.example.dev:8443" });
    const mine = authenticator(listed.store, { owner });
    expect((await listed.signIn(mine, other)).status).toBe(200);
    expect((await listed.unlock(mine, listed.session, other)).status).toBe(200);
  });

  it("is refused at sign-in and unlock once they do not, unlike one without an owner", async () => {
    const t = app({ OIDC_ALLOWED_EMAILS: "bob@example.test" });
    const answer = authenticator(t.store, { owner });
    const res = await t.signIn(answer);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toMatch(/no longer allowed/);
    expect(cookieOf(res, COOKIE_NAME)).toBeUndefined();
    const unlock = await t.unlock(answer, t.session);
    expect(unlock.status).toBe(403);
    expect(((await unlock.json()) as { message: string }).message).toMatch(/no longer allowed/);
    expect((await t.signIn(authenticator(t.store, {}))).status).toBe(200);
  });

  it("needs a sign-in through the provider again after signing out the other devices", async () => {
    const t = app({ APP_ALLOWED_HOSTS: "pocket.example.dev,pp.test", OIDC_ALLOWED_GROUPS: "pve-admins" });
    const answer = authenticator(t.store, { owner });
    const others = authenticator(t.store, { owner: { sub: "user-2", email: "alice@example.test", groups: [] } });
    const unowned = authenticator(t.store, {});
    const before = await t.signIn(answer);
    // The passkey sign-in is no word from the provider: the session says when that was.
    expect(verifySession(t.config.sessionKey, cookieOf(before, COOKIE_NAME))?.ownerAt).toBe(Math.floor(t.store.data.passkeys[0]!.createdAt / 1000));
    const out = await t.app.request("/api/security/sign-out-others", {
      method: "POST",
      headers: { host: "pocket.example.dev", origin, cookie: t.session, "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify({ password: base.APP_PASSWORD }),
    });
    expect(out.status).toBe(200);
    const message = async (res: Response) => ((await res.json()) as { message: string }).message;
    const refused = await t.signIn(answer);
    expect(refused.status).toBe(401);
    expect(await message(refused)).toMatch(/^Sign in with .+ once to use this passkey again$/);
    const session = `${COOKIE_NAME}=${cookieOf(out, COOKIE_NAME)}`;
    expect((await t.unlock(answer, session)).status).toBe(403);
    expect((await t.signIn(unowned)).status).toBe(200);
    // In the same second as the sign-out, and with another e-mail at the provider by now.
    provider.user = { ...provider.user, email: "alice2@example.test" };
    const oidc = await flow(t);
    expect(oidc.location).toBe("/");
    expect(t.store.data.passkeys[0]!.owner).toEqual({ ...owner, email: "alice2@example.test" });
    expect(t.store.data.passkeys[0]!.ownerConfirmedAt).toBe(oidc.sessionData!.ownerAt);
    const again = await t.signIn(answer);
    expect(again.status).toBe(200);
    expect(verifySession(t.config.sessionKey, cookieOf(again, COOKIE_NAME))?.ownerAt).toBe(oidc.sessionData!.ownerAt);
    expect((await t.unlock(answer, `${COOKIE_NAME}=${oidc.session}`)).status).toBe(200);
    expect((await t.signIn(others)).status).toBe(401);
  });

  it("does not take a confirmation from the future, or one from before the sign-out", () => {
    const cfg = loadConfig(oidcEnv()).oidc;
    const passkey = { owner, createdAt: 1_000_000, ownerConfirmedAt: undefined as number | undefined };
    const ok = (signedOutAt: number, at?: number) => passkeyOwnerRefusal(cfg, { ...passkey, ownerConfirmedAt: at }, signedOutAt, 5000) === null;
    // Never signed out: nothing to confirm. Without the field, `createdAt` (ms) counts.
    expect([ok(0), ok(999), ok(1000)]).toEqual([true, true, false]);
    expect([ok(2000, 2000), ok(2000, 2001), ok(2000, 9999)]).toEqual([false, true, false]);
    // Older than the provider's word counts for, sign-out or not.
    const month = OIDC_VOUCH_TTL_S;
    const late = (at: number, now: number) => passkeyOwnerRefusal(cfg, { ...passkey, ownerConfirmedAt: at }, 0, now) === null;
    expect([late(1000, 1000 + month - 1), late(1000, 1000 + month)]).toEqual([true, false]);
    expect(passkeyOwnerRefusal(null, passkey, 2000)).toBeNull();
  });

  it("lets a locked session whose passkey is too old unlock through the provider, with OIDC_ONLY too", async () => {
    const t = app({ APP_ALLOWED_HOSTS: "pp.test,pocket.example.dev", OIDC_ONLY: "1" });
    const old = Math.floor(Date.now() / 1000) - OIDC_VOUCH_TTL_S - 1;
    const answer = authenticator(t.store, { owner, ownerConfirmedAt: old });
    expect((await t.signIn(answer)).status).toBe(401);
    // Signed in a little while ago, the app lock on and closed.
    const cookie = `${COOKIE_NAME}=${signSession(t.config.sessionKey, undefined, "passkey", "sid-1", { owner, ownerAt: old + 3600, lock: 5 })}`;
    const me = async (c: string) => t.get("/api/auth/me", c);
    expect(await (await me(cookie)).json()).toMatchObject({ locked: true, unlock: { password: false, oidc: { name: expect.any(String) } } });
    const refused = await t.unlock(answer, cookie);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toMatch(/once to use this passkey again/);
    expect((await flow(t, { cookie, purpose: "unlock" })).location).toBe("/");
    // The first request after it gets a cookie with the new time, which outlives a restart.
    const after = await me(cookie);
    expect(await after.clone().json()).toMatchObject({ locked: false });
    const renewed = verifySession(t.config.sessionKey, cookieOf(after, COOKIE_NAME))!;
    expect(renewed.ownerAt).toBe(t.store.data.passkeys[0]!.ownerConfirmedAt);
    expect(renewed.exp).toBeGreaterThan(Date.now() / 1000 + OIDC_VOUCH_TTL_S - 60);
    expect((await t.unlock(answer, cookie)).status).toBe(200);
  });

  it("remembers the owner of the session that adds it", async () => {
    const t = app({ OIDC_ONLY: "1" });
    const ownerAt = Math.floor(Date.now() / 1000) - 1000;
    const cookie = `${COOKIE_NAME}=${signSession(t.config.sessionKey, undefined, "passkey", "sid-1", { owner, ownerAt })}`;
    t.lock.verify("sid-1");
    const send = async (path: string, body: unknown) =>
      t.app.request(path, {
        method: "POST",
        headers: { host: "pocket.example.dev", origin, cookie, "x-requested-with": "pocketpve", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const { challenge } = (await (await send("/api/security/passkeys/options", {})).json()) as { challenge: string };
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const bytes = (hex: string) => Buffer.from(hex, "hex");
    const cose = Buffer.concat([bytes("a5010203262001215820"), Buffer.from(jwk.x!, "base64url"), bytes("225820"), Buffer.from(jwk.y!, "base64url")]);
    const id = randomBytes(16);
    // rpIdHash, flags (present, verified, credential attached), counter, aaguid, id length, id, key.
    const authData = Buffer.concat([createHash("sha256").update("pocket.example.dev").digest(), bytes("4500000000"), Buffer.alloc(16), bytes("0010"), id, cose]);
    // CBOR: { fmt: "none", attStmt: {}, authData }.
    const attestation = Buffer.concat([bytes("a363666d74646e6f6e656761747453746d74a068617574684461746158"), Buffer.from([authData.length]), authData]);
    const client = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin }));
    const response = {
      id: id.toString("base64url"),
      rawId: id.toString("base64url"),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: client.toString("base64url"), attestationObject: attestation.toString("base64url") },
    };
    expect((await send("/api/security/passkeys", { response })).status).toBe(200);
    expect(t.store.data.passkeys[0]!.owner).toEqual(owner);
    // Adding it from a passkey session says nothing new about the owner.
    expect(t.store.data.passkeys[0]!.ownerConfirmedAt).toBe(ownerAt);
  });

  it("gets its owner from the OIDC sign-in", async () => {
    provider.user = { ...provider.user, groups: ["pve-admins", "staff"] };
    const r = await flow(setup(oidcEnv({ OIDC_ALLOWED_GROUPS: "pve-admins" })));
    expect(r.sessionData?.owner).toEqual(owner);
    provider.user = { sub: "user-1", email: "alice@example.test", email_verified: false, groups: ["pve-admins"] };
    const unverified = await flow(setup(oidcEnv({ OIDC_ALLOWED_GROUPS: "pve-admins" })));
    expect(unverified.sessionData?.owner).toEqual({ sub: "user-1", groups: ["pve-admins"] });
  });
});
