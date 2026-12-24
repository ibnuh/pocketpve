import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActivityLog } from "../activity/log.ts";
import type { ActivityInput } from "../activity/types.ts";
import { createApp } from "../app.ts";
import { AppLock } from "../auth/applock.ts";
import { MockProvider } from "../auth/oidc-mock.ts";
import { TX_COOKIE, accessRefusal, signTx, verifyTx } from "../auth/oidc.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { COOKIE_NAME, LOCK_COOKIE, readCookie, signLockCookie, signSession, verifyLockCookie, verifySession } from "../session.ts";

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

function setup(env: Record<string, string>, lock = new AppLock()) {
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
  });
  const get = (path: string, cookie = "") => app.request(path, { headers: { host: HOST, cookie, "user-agent": "Mozilla/5.0 (iPhone)" } });
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, {
      method: "POST",
      headers: { host: HOST, origin: `http://${HOST}`, cookie, "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { app, config, events, get, post, lock };
}

const cookieOf = (res: Response, name: string) => {
  for (const line of res.headers.getSetCookie()) {
    const value = readCookie(line.split(";")[0], name);
    if (value) return value;
  }
  return undefined;
};

/** The whole browser round trip: start, the provider's authorize, the callback. */
async function flow(s: ReturnType<typeof setup>, { cookie = "", purpose = "" } = {}) {
  const start = await s.get(`/api/auth/oidc/start${purpose ? `?purpose=${purpose}` : ""}`, cookie);
  expect(start.status).toBe(302);
  const tx = cookieOf(start, TX_COOKIE);
  expect(start.headers.get("set-cookie")).toMatch(/pp_oidc=.*SameSite=Lax/);
  const authorize = new URL(start.headers.get("location")!);
  expect(authorize.origin).toBe(provider.issuer);
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("redirect_uri")).toBe(`http://${HOST}/api/auth/oidc/callback`);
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
      expect(authorize.searchParams.get("max_age")).toBeNull();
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
