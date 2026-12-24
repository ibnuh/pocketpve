import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { AppLock, REVERIFY_MS } from "../auth/applock.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { COOKIE_NAME, LOCK_COOKIE, readCookie, signLockCookie, signSession, verifyLockCookie, verifySession } from "../session.ts";

const env = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse battery",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};

afterEach(() => vi.useRealTimers());

function setup(extra: Record<string, string> = {}, lock = new AppLock()) {
  const config = loadConfig({ ...env, ...extra });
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
    hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(1), invalidate: () => {} } }))),
    vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
    distDir: "/nonexistent",
    lock,
  });
  let cookie = "";
  const take = (res: Response) => {
    for (const line of res.headers.getSetCookie()) {
      const v = readCookie(line.split(";")[0], COOKIE_NAME);
      if (v !== undefined) cookie = v ? `${COOKIE_NAME}=${v}` : "";
    }
    return res;
  };
  const req = async (method: string, path: string, body?: unknown) =>
    take(
      await app.request(path, {
        method,
        headers: { cookie, "x-requested-with": "pocketpve", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const signIn = async () => expect((await req("POST", "/api/auth/login", { password: env.APP_PASSWORD })).status).toBe(200);
  return { app, config, lock, req, signIn, cookie: () => cookie, setCookie: (c: string) => void (cookie = c) };
}

describe("app lock", () => {
  it("is off by default and turns on per session, in the signed cookie", async () => {
    const s = setup();
    await s.signIn();
    expect(await (await s.req("GET", "/api/auth/me")).json()).toMatchObject({ locked: false, lock: { minutes: null } });
    expect((await s.req("POST", "/api/lock/settings", { minutes: 7 })).status).toBe(400);
    const on = await s.req("POST", "/api/lock/settings", { minutes: 5 });
    expect(on.status).toBe(200);
    expect(verifySession(s.config.sessionKey, s.cookie().split("=")[1])?.lock).toBe(5);
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
  });

  it("locks now, refuses every API call with 423, hides the hosts, and unlocks with the password", async () => {
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 5 });
    expect((await s.req("POST", "/api/lock/lock")).status).toBe(200);
    for (const path of ["/api/overview", "/api/pve/cluster/resources", "/api/security", "/api/activity"]) expect((await s.req("GET", path)).status).toBe(423);
    expect((await s.req("POST", "/api/pve/nodes/proxmox/qemu/101/status/start")).status).toBe(423);
    const me = await (await s.req("GET", "/api/auth/me")).json();
    expect(me).toEqual({ authenticated: true, locked: true, lock: { minutes: 5, locked: true, unlockedUntil: null }, unlock: { passkey: false, password: true, oidc: null } });
    // Changing the lock is not a way out.
    expect((await s.req("POST", "/api/lock/settings", { minutes: 0 })).status).toBe(423);
    expect((await s.req("POST", "/api/lock/unlock", { password: "wrong password!!" })).status).toBe(403);
    expect((await s.req("GET", "/api/overview")).status).toBe(423);
    const ok = await s.req("POST", "/api/lock/unlock", { password: env.APP_PASSWORD });
    expect(await ok.json()).toMatchObject({ ok: true, locked: false });
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
  });

  it("says how long ago a factor was verified, only while unlocked", () => {
    const lock = new AppLock();
    const session = { iat: 0, exp: 0, method: "password", sid: "a", lock: 5 } as const;
    lock.verify("a", 1_000);
    expect(lock.state(session, 61_000).verifiedAgo).toBe(60_000);
    lock.lock("a");
    expect(lock.state(session, 61_000)).not.toHaveProperty("verifiedAgo");
    lock.start("b", 5, 1_000);
    expect(lock.state({ ...session, sid: "b" }, 2_000)).not.toHaveProperty("verifiedAgo");
  });

  it("an older cookie put back by a late answer does not turn the lock off", async () => {
    const s = setup();
    await s.signIn();
    const before = s.cookie();
    await s.req("POST", "/api/lock/settings", { minutes: 5 });
    s.setCookie(before);
    expect(await (await s.req("GET", "/api/auth/me")).json()).toMatchObject({ lock: { minutes: 5 } });
    // Put right in the browser too.
    expect(verifySession(s.config.sessionKey, s.cookie().split("=")[1])?.lock).toBe(5);
    s.setCookie(before);
    s.lock.lock(verifySession(s.config.sessionKey, before.split("=")[1])!.sid!);
    expect((await s.req("GET", "/api/overview")).status).toBe(423);
    // And the other way round: a lock turned off stays off.
    await s.req("POST", "/api/lock/unlock", { password: env.APP_PASSWORD });
    const locked = s.cookie();
    expect((await s.req("POST", "/api/lock/settings", { minutes: 0 })).status).toBe(200);
    s.setCookie(locked);
    expect(await (await s.req("GET", "/api/auth/me")).json()).toMatchObject({ lock: { minutes: null } });
  });

  it("finds pp_lock behind one a sibling subdomain put in front", async () => {
    const s = setup();
    const own = `${LOCK_COOKIE}=${signLockCookie(s.config.sessionKey, 5)}`;
    const res = await s.app.request("/api/auth/login", {
      method: "POST",
      headers: { cookie: `${LOCK_COOKIE}=tossed; ${own}`, "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify({ password: env.APP_PASSWORD }),
    });
    const session = res.headers.getSetCookie().map((l) => readCookie(l.split(";")[0], COOKIE_NAME)).find(Boolean);
    expect(verifySession(s.config.sessionKey, session)?.lock).toBe(5);
  });

  it("locks after the chosen minutes without activity; activity keeps it open", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 1 });
    vi.setSystemTime(Date.now() + 50_000);
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
    vi.setSystemTime(Date.now() + 50_000);
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
    // /me does not count as activity (it is what the app asks first after a resume).
    vi.setSystemTime(Date.now() + 30_000);
    expect(await (await s.req("GET", "/api/auth/me")).json()).toMatchObject({ locked: false });
    vi.setSystemTime(Date.now() + 31_000);
    expect((await s.req("GET", "/api/overview")).status).toBe(423);
    // Sticky: a later request does not reopen it.
    expect((await s.req("GET", "/api/overview")).status).toBe(423);
  });

  it("does not count a plain read as activity: a page elsewhere on the same site can send one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 1 });
    vi.setSystemTime(Date.now() + 50_000);
    expect((await s.app.request("/api/security", { headers: { cookie: s.cookie() } })).status).toBe(200);
    vi.setSystemTime(Date.now() + 11_000);
    expect((await s.req("GET", "/api/security")).status).toBe(423);
  });

  it("fails closed after a server restart", async () => {
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 15 });
    const restarted = setup({}, new AppLock());
    restarted.setCookie(s.cookie());
    expect((await restarted.req("GET", "/api/overview")).status).toBe(423);
    // A session without the lock is not affected by the restart.
    const plain = setup({}, new AppLock());
    plain.setCookie(`${COOKIE_NAME}=${signSession(plain.config.sessionKey)}`);
    expect((await plain.req("GET", "/api/overview")).status).toBe(200);
  });

  it("needs a recent verification to turn the lock off or make it longer", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 15 });
    vi.setSystemTime(Date.now() + REVERIFY_MS + 1000);
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
    // Stronger is fine; weaker is not, until the password (or a passkey) is given again.
    expect((await s.req("POST", "/api/lock/settings", { minutes: 5 })).status).toBe(200);
    const off = await s.req("POST", "/api/lock/settings", { minutes: 0 });
    expect(off.status).toBe(403);
    expect(await off.json()).toMatchObject({ need: "verify" });
    expect((await s.req("POST", "/api/lock/unlock", { password: env.APP_PASSWORD })).status).toBe(200);
    expect((await s.req("POST", "/api/lock/settings", { minutes: 0 })).status).toBe(200);
    expect(verifySession(s.config.sessionKey, s.cookie().split("=")[1])?.lock).toBeUndefined();
  });

  it("judges a change against the lock in force when the body has arrived", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const s = setup();
    await s.signIn();
    const sid = verifySession(s.config.sessionKey, s.cookie().split("=")[1])!.sid!;
    vi.setSystemTime(Date.now() + REVERIFY_MS + 1000);
    const bytes = new TextEncoder().encode(JSON.stringify({ minutes: 0 }));
    // The body is held back until the lock has been turned on by another request.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          s.lock.start(sid, 5);
          controller.enqueue(bytes);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await s.app.request("/api/lock/settings", {
      method: "POST",
      headers: { cookie: s.cookie(), "x-requested-with": "pocketpve", "content-type": "application/json", "content-length": String(bytes.length) },
      body,
      duplex: "half",
    } as RequestInit);
    expect([res.status, await res.json()]).toMatchObject([403, { need: "verify" }]);
    expect(s.lock.chosen(sid)).toBe(5);
  });

  it("keeps the lock across a new sign-in on the same device", async () => {
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 5 });
    await s.req("POST", "/api/lock/lock");
    await s.signIn();
    const session = verifySession(s.config.sessionKey, s.cookie().split("=")[1]);
    expect(session?.lock).toBe(5);
    // Signing in is a verification: the new session starts unlocked.
    expect((await s.req("GET", "/api/overview")).status).toBe(200);
  });

  it("keeps pp_lock while the lock is on: turning it on, changing it, a daily renewal and /me; off clears it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const s = setup();
    await s.signIn();
    /** The minutes in the pp_lock this answer sets, null when it clears it, undefined when it leaves it alone. */
    const set = (res: Response) => {
      const line = res.headers.getSetCookie().filter((l) => l.startsWith(`${LOCK_COOKIE}=`)).at(-1);
      if (!line) return undefined;
      return /Max-Age=0/.test(line) ? null : verifyLockCookie(s.config.sessionKey, readCookie(line.split(";")[0], LOCK_COOKIE))?.lock;
    };
    expect(set(await s.req("GET", "/api/auth/me"))).toBeUndefined();
    expect(set(await s.req("POST", "/api/lock/settings", { minutes: 15 }))).toBe(15);
    expect(set(await s.req("POST", "/api/lock/settings", { minutes: 5 }))).toBe(5);
    // A session from before pp_lock was kept, or a browser that dropped it: the next /me puts it back, locked or not.
    expect(set(await s.req("GET", "/api/auth/me"))).toBe(5);
    await s.req("POST", "/api/lock/lock");
    expect(set(await s.req("GET", "/api/auth/me"))).toBe(5);
    const session = s.cookie();
    s.setCookie(`${session}; ${LOCK_COOKIE}=${signLockCookie(s.config.sessionKey, 5)}`);
    expect(set(await s.req("GET", "/api/auth/me"))).toBeUndefined();
    // Rolls with the session, so it cannot run out first.
    s.setCookie(session);
    vi.setSystemTime(Date.now() + 25 * 3600_000);
    expect(set(await s.req("GET", "/api/overview"))).toBe(5);
    await s.req("POST", "/api/lock/unlock", { password: env.APP_PASSWORD });
    expect(set(await s.req("POST", "/api/lock/settings", { minutes: 0 }))).toBeNull();
    expect(set(await s.req("GET", "/api/auth/me"))).toBeUndefined();
    // Left over (an older answer arrived last): it goes, or the next sign-in would turn the lock on again.
    s.setCookie(`${s.cookie()}; ${LOCK_COOKIE}=${signLockCookie(s.config.sessionKey, 5)}`);
    expect(set(await s.req("GET", "/api/auth/me"))).toBeNull();
  });

  it("keeps the lock across signing out: pp_lock carries it to the next sign-in", async () => {
    const s = setup();
    await s.signIn();
    await s.req("POST", "/api/lock/settings", { minutes: 5 });
    await s.req("POST", "/api/lock/lock");
    const out = await s.req("POST", "/api/auth/logout");
    expect(s.cookie()).toBe("");
    const line = out.headers.getSetCookie().find((l) => l.startsWith(`${LOCK_COOKIE}=`))!;
    expect(line).toMatch(/; Path=\/api\/auth; HttpOnly; SameSite=Lax; Max-Age=2592000/);
    const value = readCookie(line.split(";")[0], LOCK_COOKIE)!;
    expect(verifyLockCookie(s.config.sessionKey, value)).toEqual({ lock: 5, forcedFresh: true });
    // Signed in again on this browser (no session cookie, only pp_lock): the lock is back.
    const login = await s.app.request("/api/auth/login", {
      method: "POST",
      headers: { cookie: `${LOCK_COOKIE}=${value}`, "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify({ password: env.APP_PASSWORD }),
    });
    expect(login.status).toBe(200);
    const sessionValue = login.headers.getSetCookie().map((l) => readCookie(l.split(";")[0], COOKIE_NAME)).find(Boolean);
    expect(verifySession(s.config.sessionKey, sessionValue)?.lock).toBe(5);
    const kept = login.headers.getSetCookie().map((l) => readCookie(l.split(";")[0], LOCK_COOKIE)).find(Boolean);
    expect(verifyLockCookie(s.config.sessionKey, kept)?.lock).toBe(5);
  });

  it("sets no pp_lock when the device had no lock, and signing out twice is harmless", async () => {
    const s = setup();
    await s.signIn();
    const out = await s.req("POST", "/api/auth/logout");
    expect(out.headers.getSetCookie().some((l) => l.startsWith(`${LOCK_COOKIE}=`))).toBe(false);
    const again = await s.req("POST", "/api/auth/logout");
    expect(again.status).toBe(200);
    expect(again.headers.getSetCookie().some((l) => l.startsWith(`${LOCK_COOKIE}=`))).toBe(false);
  });

  it("closes the session's consoles when it signs out", async () => {
    const s = setup();
    const closed: string[] = [];
    s.lock.onLock((sid) => closed.push(sid));
    await s.signIn();
    const sid = verifySession(s.config.sessionKey, s.cookie().split("=")[1])!.sid!;
    await s.req("POST", "/api/auth/logout");
    expect(closed).toEqual([sid]);
  });

  it("refuses a password unlock with OIDC_ONLY", async () => {
    const s = setup({
      APP_ALLOWED_HOSTS: "pp.test",
      OIDC_ISSUER: "https://idp.test",
      OIDC_CLIENT_ID: "x",
      OIDC_ALLOWED_GROUPS: "g",
      OIDC_ONLY: "1",
    });
    s.setCookie(`${COOKIE_NAME}=${signSession(s.config.sessionKey, undefined, "oidc", "sid1", { lock: 5 })}`);
    const res = await s.app.request("/api/lock/unlock", {
      method: "POST",
      headers: { host: "pp.test", cookie: s.cookie(), "x-requested-with": "pocketpve", "content-type": "application/json" },
      body: JSON.stringify({ password: env.APP_PASSWORD }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { message: string }).message).toMatch(/OIDC_ONLY/);
  });

  it("tells the consoles when a session locks", () => {
    const lock = new AppLock();
    const seen: string[] = [];
    lock.onLock((sid) => seen.push(sid));
    lock.verify("a");
    lock.lock("a");
    expect(seen).toEqual(["a"]);
    expect(lock.state({ iat: 0, exp: 0, method: "password", sid: "a", lock: 5 }).locked).toBe(true);
    lock.verify("a");
    expect(lock.state({ iat: 0, exp: 0, method: "password", sid: "a", lock: 5 }).locked).toBe(false);
  });
});
