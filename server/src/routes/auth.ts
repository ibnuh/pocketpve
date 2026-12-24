import { Hono } from "hono";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { checkPassword, requestIp, saveQuietly, type AuthKit } from "../auth/kit.ts";
import { relyingParty, requestRpId } from "../auth/policy.ts";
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
  signClaims,
  signLockCookie,
  verifyLockCookie,
  verifySession,
  type AuthMethod,
  type Session,
  type SessionClaims,
} from "../session.ts";

/**
 * Validates the session cookie and re-issues it once a day so the 30 days keep rolling. The
 * `pp_lock` of a device with the app lock on rolls along, and is put right when it does not
 * match the session (only seen on /api/auth, where the browser sends it). A cookie older than
 * the last lock setting is put right too.
 */
export function currentSession(c: Ctx, { config, lock }: Pick<AuthKit, "config" | "lock">): Session | null {
  const secret = config.sessionKey;
  const session = verifySession(secret, readCookie(c.req.header("cookie"), COOKIE_NAME));
  if (!session) return null;
  const secure = isHttps(c.env?.incoming, config.trustedProxies);
  const chosen = lock.chosen(session.sid);
  const stale = chosen !== undefined && chosen !== (session.lock ?? 0);
  if (stale && chosen) session.lock = chosen;
  else if (stale) delete session.lock;
  const renew = stale || Date.now() / 1000 - session.iat > RENEW_AFTER_S;
  if (renew) c.header("Set-Cookie", sessionCookie(signClaims(secret, claimsOf(session)), secure), { append: true });
  const differs = c.req.path.startsWith(`${LOCK_COOKIE_PATH}/`) && signedOutLock(c, secret) !== session.lock;
  if (differs || (renew && session.lock)) keepLock(c, secret, session.lock, secure);
  return session;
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
 * `pp_lock`) must not be a way around it.
 */
export function startSession(c: Ctx, kit: AuthKit, method: AuthMethod, extra: Pick<Session, "sub" | "email"> = {}, knownLock?: number): string {
  const { config, lock } = kit;
  const secure = isHttps(c.env?.incoming, config.trustedProxies);
  const cookies = c.req.header("cookie");
  // `knownLock`: the OIDC callback, which does not get the (SameSite=Strict) cookie.
  const previous =
    knownLock ?? verifySession(config.sessionKey, readCookie(cookies, COOKIE_NAME))?.lock ?? signedOutLock(c, config.sessionKey);
  const sid = newSid();
  lock.verify(sid);
  const claims: SessionClaims = { method, sid, ...extra, ...(previous ? { lock: previous } : {}) };
  const cookie = sessionCookie(signClaims(config.sessionKey, claims), secure);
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

function tooMany(c: Ctx, wait: number) {
  c.header("Retry-After", String(wait));
  return fail(c, 429, "Too many failed sign-ins, try again later");
}

export function authRoutes({ config, hosts }: Deps, kit: AuthKit) {
  const app = new Hono<AppEnv>();
  const { limiter, optionsLimiter, store, challenges } = kit;
  const signIn = (c: Ctx, method: AuthMethod) => startSession(c, kit, method);
  const nodeOf = nodeNames();

  app.post("/login", async (c) => {
    const ip = requestIp(c, config);
    const body = (await c.req.json().catch(() => null)) as { password?: unknown; code?: unknown } | null;
    const result = await checkPassword(kit, ip, body, 401);
    if ("need" in result) return c.json({ ok: false, need: "totp" });
    if (!result.ok) {
      if (result.status === 429) return tooMany(c, result.retryAfter ?? 60);
      return fail(c, result.status, result.message);
    }
    signIn(c, result.method);
    return c.json({ ok: true, ...(result.recoveryCodesLeft !== undefined ? { recoveryCodesLeft: result.recoveryCodesLeft } : {}) });
  });

  /** Options for `navigator.credentials.get`: any passkey of this host name (discoverable). */
  app.post("/passkey/options", async (c) => {
    // Open to anyone, and each answer holds a challenge: limited per client address.
    const ip = requestIp(c, config);
    const wait = optionsLimiter.retryAfter(ip);
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return fail(c, 429, "Too many passkey requests, try again later");
    }
    optionsLimiter.fail(ip);
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const options = await generateAuthenticationOptions({ rpID: rp.rpId, userVerification: "required", timeout: CHALLENGE_TTL_MS });
    challenges.add(options.challenge, "login", rp.rpId, rp.origin);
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
    const entry = challenge ? challenges.take(challenge, "login", rp.rpId) : null;
    if (!challenge || !entry || entry.origin !== rp.origin) return fail(c, 401, "The passkey request expired. Try again.");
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
      console.warn(`passkey sign-in refused: ${(e as Error).message}`);
      return fail(c, 401, "The passkey could not be verified");
    }
    if (!verified.verified) return fail(c, 401, "The passkey could not be verified");
    limiter.forgive(ip, counted);
    passkey.counter = verified.authenticationInfo.newCounter;
    passkey.backedUp = verified.authenticationInfo.credentialBackedUp;
    passkey.lastUsedAt = Date.now();
    saveQuietly(store);
    signIn(c, "passkey");
    return c.json({ ok: true });
  });

  app.post("/logout", (c) => {
    const secure = isHttps(c.env?.incoming, config.trustedProxies);
    // Not `currentSession`: a session on its way out gets no renewed cookie.
    const session = verifySession(config.sessionKey, readCookie(c.req.header("cookie"), COOKIE_NAME));
    // Its consoles close now (they would otherwise outlive the cookie).
    if (session?.sid) kit.lock.lock(session.sid);
    // A device with the app lock on keeps it signed out: the next sign-in here keeps the lock,
    // and an OIDC one asks the provider for a fresh login.
    if (session?.lock) keepLock(c, config.sessionKey, session.lock, secure);
    c.header("Set-Cookie", sessionCookie("", secure, 0), { append: true });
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
