import { Hono } from "hono";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { logSafe } from "../activity/redact.ts";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { checkPassword, requestIp, saveQuietly, type AuthKit } from "../auth/kit.ts";
import { ownerConfirmedAt, passkeyOwnerRefusal } from "../auth/oidc.ts";
import { passkeyAddressRefusal, relyingParty, requestRpId } from "../auth/policy.ts";
import type { Host } from "../hosts.ts";
import type { AppEnv, Ctx, Deps } from "../http.ts";
import { fail, isHttps, requestHost } from "../http.ts";
import type { Config } from "../config.ts";
import {
  COOKIE_NAME,
  LOCK_COOKIE,
  LOCK_COOKIE_PATH,
  RENEW_AFTER_S,
  claimsOf,
  lockCookie,
  newSid,
  readCookie,
  readCookies,
  sessionCookie,
  signLockCookie,
  verifyLockCookie,
  verifySession,
  type AuthMethod,
  type Session,
  type SessionClaims,
} from "../session.ts";
import type { LiveSession } from "../auth/sessions.ts";

/**
 * Validates the session cookie and re-issues it once a day so the 30 days keep rolling. The
 * `pp_lock` of a device with the app lock on rolls along, and is put right when it does not
 * match the session (only seen on /api/auth, where the browser sends it). A cookie older than
 * the last lock setting is put right too.
 */
export function currentSession(c: Ctx, { config, lock, sessions }: Pick<AuthKit, "config" | "lock" | "sessions">): LiveSession | null {
  const secret = config.sessionKey;
  const session = sessions.fromCookies(c.req.header("cookie"));
  if (!session) return null;
  const secure = isHttps(c.env?.incoming, config.trustedProxies);
  const chosen = lock.chosen(session.sid);
  const stale = chosen !== undefined && chosen !== (session.lock ?? 0);
  if (stale && chosen) session.lock = chosen;
  else if (stale) delete session.lock;
  if (session.sid && session.lock) sessions.noteLock(session.sid, true);
  const renew = !session.ending && (stale || Date.now() / 1000 - session.iat > RENEW_AFTER_S);
  if (renew) c.header("Set-Cookie", sessionCookie(sessions.sign(claimsOf(session)), secure), { append: true });
  const differs = c.req.path.startsWith(`${LOCK_COOKIE_PATH}/`) && signedOutLock(c, secret) !== session.lock;
  if (differs || (renew && session.lock)) keepLock(c, secret, session.lock, secure);
  return session;
}

/**
 * The app lock in this browser's session cookie, ended sessions included: it is a setting of
 * the device, which signing out (here or from elsewhere) does not change.
 */
function cookieLock(cookies: string | undefined, secret: string): number | undefined {
  for (const value of readCookies(cookies, COOKIE_NAME)) {
    const lock = verifySession(secret, value)?.lock;
    if (lock) return lock;
  }
  return undefined;
}

/** Sets `pp_lock` to this app lock, or takes it away when the lock is off. */
export function keepLock(c: Ctx, secret: string, lock: number | undefined, secure: boolean): void {
  c.header("Set-Cookie", lock ? lockCookie(signLockCookie(secret, lock), secure) : lockCookie("", secure, 0), { append: true });
}

/** The app lock this browser keeps apart from its session (`pp_lock`), if any. */
export function signedOutLock(c: Ctx, secret: string): number | undefined {
  for (const value of readCookies(c.req.header("cookie"), LOCK_COOKIE)) {
    const known = verifyLockCookie(secret, value);
    if (known) return known.lock;
  }
  return undefined;
}

/**
 * Starts a new session (any sign-in method). A device that had the app lock on keeps it:
 * the lock is a setting of the device, and signing in again (or signing out first, see
 * `pp_lock`) must not be a way around it. `verified` is false for a sign-in that proves no
 * recent login (a provider answering from its own session): what needs a fresh check asks for one.
 */
export function startSession(
  c: Ctx,
  kit: AuthKit,
  method: AuthMethod,
  extra: Pick<Session, "sub" | "email" | "owner" | "ownerAt"> = {},
  knownLock?: number,
  verified = true,
): string {
  const { config, lock, sessions } = kit;
  const secure = isHttps(c.env?.incoming, config.trustedProxies);
  const cookies = c.req.header("cookie");
  // `knownLock`: the OIDC callback, which does not get the (SameSite=Strict) cookie.
  const previous = knownLock ?? cookieLock(cookies, config.sessionKey) ?? signedOutLock(c, config.sessionKey);
  const sid = newSid();
  if (verified) lock.verify(sid);
  if (previous) sessions.noteLock(sid, true);
  const claims: SessionClaims = { method, sid, ...extra, ...(previous ? { lock: previous } : {}) };
  const cookie = sessionCookie(sessions.sign(claims), secure);
  c.header("Set-Cookie", cookie, { append: true });
  // Kept next to the session, which a navigation from another site does not send. An invalid one goes.
  if (previous || readCookie(cookies, LOCK_COOKIE) !== undefined) keepLock(c, config.sessionKey, previous, secure);
  return cookie;
}

/** How a signed-out browser can sign in here (the login screen asks /me). */
export function loginOptions(config: Config) {
  return { password: !config.oidcOnly, oidc: config.oidc ? { name: config.oidc.name } : null };
}

/** How long /me waits for the name of a node it has not asked for yet. */
export const NODE_WAIT_MS = 800;

/**
 * `localNode()` for /me, which must not wait for a host that is down: the app shows nothing
 * until /me has answered. A host that did not answer the last time is not waited for at all;
 * the lookup goes on in the background, so its name is there once the host is back.
 */
function nodeNames(): (host: Host) => Promise<string | null> {
  const running = new Map<string, Promise<string | null>>();
  const silent = new Set<string>();
  return async (host) => {
    let lookup = running.get(host.id);
    if (!lookup) {
      lookup = host.pve.localNode().finally(() => running.delete(host.id));
      running.set(host.id, lookup);
    }
    // A name already known wins even against 0 ms: it resolves before any timer.
    const ms = silent.has(host.id) ? 0 : NODE_WAIT_MS;
    const node = await Promise.race([lookup, new Promise<null>((resolve) => setTimeout(resolve, ms, null).unref())]);
    if (node === null) silent.add(host.id);
    else silent.delete(host.id);
    return node;
  };
}

/** Whether an OIDC flow can come back to this address (OIDC_REDIRECT_URI names one address). */
export function oidcHere(c: Ctx, config: Config): boolean {
  const fixed = config.oidc?.redirectUri;
  if (!fixed) return true;
  return requestHost(c.req.header(), c.env?.incoming, config.trustedProxies) === fixed.host;
}

function tooMany(c: Ctx, wait: number, message = "Too many failed sign-ins, try again later") {
  c.header("Retry-After", String(wait));
  return fail(c, 429, message);
}

export function authRoutes({ config, hosts }: Deps, kit: AuthKit) {
  const app = new Hono<AppEnv>();
  const { limiter, optionsLimiter, store, challenges } = kit;
  const signIn = (c: Ctx, method: AuthMethod, extra: Pick<Session, "owner" | "ownerAt"> = {}) => startSession(c, kit, method, extra);
  const nodeOf = nodeNames();

  app.post("/login", async (c) => {
    const ip = requestIp(c, config);
    const body = (await c.req.json().catch(() => null)) as { password?: unknown; code?: unknown } | null;
    const result = await checkPassword(kit, ip, body, 401);
    if ("need" in result) return c.json({ ok: false, need: "totp" });
    if (!result.ok) {
      if (result.status === 429) return tooMany(c, result.retryAfter ?? 60, result.message);
      return fail(c, result.status, result.message);
    }
    signIn(c, result.method);
    return c.json({ ok: true, ...(result.recoveryCodesLeft !== undefined ? { recoveryCodesLeft: result.recoveryCodesLeft } : {}) });
  });

  /** Options for `navigator.credentials.get`: any passkey of this host name (discoverable). */
  app.post("/passkey/options", async (c) => {
    // Open to anyone: limited per client address.
    const ip = requestIp(c, config);
    const wait = optionsLimiter.retryAfter(ip);
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return fail(c, 429, "Too many passkey requests, try again later");
    }
    optionsLimiter.fail(ip);
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const challenge = challenges.issueLogin(rp.rpId, rp.origin);
    const options = await generateAuthenticationOptions({ rpID: rp.rpId, challenge, userVerification: "required", timeout: CHALLENGE_TTL_MS });
    return c.json(options);
  });

  app.post("/passkey/login", async (c) => {
    const ip = requestIp(c, config);
    const body = (await c.req.json().catch(() => null)) as { response?: unknown } | null;
    const wait = limiter.retryAfter(ip);
    if (wait > 0) return tooMany(c, wait);
    const counted = limiter.fail(ip);
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const response = body?.response as AuthenticationResponseJSON | undefined;
    const challenge = clientChallenge(response);
    if (!challenge || !challenges.checkLogin(challenge, rp.rpId, rp.origin)) return fail(c, 401, "The passkey request expired. Try again.");
    const passkey = typeof response?.id === "string" ? store.passkey(response.id) : undefined;
    if (!passkey || passkey.rpId !== rp.rpId) return fail(c, 401, "This passkey is not registered for this address");
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response: response!,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        credential: {
          id: passkey.id,
          publicKey: Buffer.from(passkey.publicKey, "base64url"),
          counter: passkey.counter,
          transports: passkey.transports,
        },
        requireUserVerification: true,
      });
    } catch (e) {
      console.warn(`passkey sign-in refused: ${logSafe((e as Error).message)}`);
      return fail(c, 401, "The passkey could not be verified");
    }
    if (!verified.verified) return fail(c, 401, "The passkey could not be verified");
    if (!challenges.useLogin(challenge)) return fail(c, 401, "The passkey request expired. Try again.");
    const refusal = passkeyAddressRefusal(passkey, rp, config.allowedHosts) ?? passkeyOwnerRefusal(config.oidc, passkey, kit.sessions.othersSignedOutAt());
    if (refusal) return fail(c, 401, refusal);
    limiter.forgive(ip, counted);
    passkey.counter = verified.authenticationInfo.newCounter;
    passkey.backedUp = verified.authenticationInfo.credentialBackedUp;
    passkey.lastUsedAt = Date.now();
    saveQuietly(store);
    signIn(c, "passkey", passkey.owner ? { owner: passkey.owner, ownerAt: ownerConfirmedAt(passkey) } : {});
    return c.json({ ok: true });
  });

  app.post("/logout", async (c) => {
    const secure = isHttps(c.env?.incoming, config.trustedProxies);
    // Not `currentSession`: a session on its way out gets no renewed cookie. Every valid one
    // sent is ended, so that no copy of it works any more.
    const cookies = c.req.header("cookie");
    const saved: Promise<void>[] = [];
    for (const value of readCookies(cookies, COOKIE_NAME)) {
      const sid = kit.sessions.verify(value)?.sid;
      if (!sid) continue;
      // Its consoles close now (they would otherwise outlive the cookie).
      kit.lock.lock(sid);
      saved.push(kit.sessions.revoke(sid));
    }
    // A device with the app lock on keeps it signed out: the next sign-in here keeps the lock,
    // and an OIDC one asks the provider for a fresh login.
    const locked = cookieLock(cookies, config.sessionKey);
    if (locked) keepLock(c, config.sessionKey, locked, secure);
    c.header("Set-Cookie", sessionCookie("", secure, 0), { append: true });
    await Promise.all(saved);
    return c.json({ ok: true });
  });

  app.get("/me", async (c) => {
    const session = currentSession(c, kit);
    if (!session) return c.json({ authenticated: false, login: loginOptions(config) });
    // `state` does not count as activity: /me is polled, and is the first call after a resume.
    const lock = kit.lock.state(session);
    if (lock.locked) {
      // Nothing about the hosts while locked: only what the lock screen needs.
      const rpId = requestRpId(c.req.header(), c.env?.incoming, config.trustedProxies);
      return c.json({
        authenticated: true,
        locked: true,
        lock,
        unlock: {
          passkey: store.data.passkeys.some((p) => p.rpId === rpId),
          password: !config.oidcOnly,
          oidc: kit.oidc && oidcHere(c, config) ? { name: config.oidc!.name } : null,
        },
      });
    }
    // Answers whatever X-PocketPVE-Host says: a device with a stale host id must still get the list.
    const nodes = await Promise.all(hosts.list.map(nodeOf));
    const list = hosts.list.map((h, i) => ({
      id: h.id,
      name: h.name,
      pve: { url: h.config.pveUrl.origin, tokenId: h.config.tokenId },
      node: nodes[i] ?? null,
      protectedVmids: h.config.protectedVmids,
      features: { sensors: h.config.sshTarget !== null, nodeShell: h.nodeShell, upgrade: h.upgrades !== null, ctUpdates: h.config.sshTarget !== null, wol: h.wake !== null },
    }));
    const first = list[0]!;
    return c.json({
      authenticated: true,
      // The top-level fields describe the first host, as they did before there were several.
      pve: first.pve,
      node: first.node,
      protectedVmids: first.protectedVmids,
      readOnly: config.readOnly,
      features: first.features,
      hosts: list,
      locked: false,
      lock,
      session: { method: session.method, ...(session.email || session.sub ? { user: session.email ?? session.sub } : {}) },
    });
  });

  /** Looks every host's node name up ahead of the first /me, without waiting. */
  return Object.assign(app, { warm: () => void hosts.list.forEach((h) => void nodeOf(h)) });
}
