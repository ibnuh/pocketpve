import { Hono } from "hono";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { checkPassword, requestIp, saveQuietly, type AuthKit } from "../auth/kit.ts";
import { relyingParty, requestRpId } from "../auth/policy.ts";
import type { Host } from "../hosts.ts";
import type { AppEnv, Ctx, Deps } from "../http.ts";
import { fail, isHttps } from "../http.ts";
import type { Config } from "../config.ts";
import {
  COOKIE_NAME,
  RENEW_AFTER_S,
  claimsOf,
  newSid,
  readCookie,
  sessionCookie,
  signClaims,
  verifySession,
  type AuthMethod,
  type Session,
  type SessionClaims,
} from "../session.ts";

/** Validates the session cookie and re-issues it once a day so the 30 days keep rolling. */
export function currentSession(c: Ctx, secret: string): Session | null {
  const session = verifySession(secret, readCookie(c.req.header("cookie"), COOKIE_NAME));
  if (!session) return null;
  if (Date.now() / 1000 - session.iat > RENEW_AFTER_S)
    c.header("Set-Cookie", sessionCookie(signClaims(secret, claimsOf(session)), isHttps(c.env?.incoming)), { append: true });
  return session;
}

/**
 * Starts a new session (any sign-in method). A device that had the app lock on keeps it:
 * the lock is a setting of the device, and signing in again must not be a way around it.
 */
export function startSession(c: Ctx, kit: AuthKit, method: AuthMethod, extra: Pick<Session, "sub" | "email"> = {}, keepLock?: number): string {
  const { config, lock } = kit;
  // `keepLock`: the OIDC callback, which does not get the (SameSite=Strict) cookie.
  const previous = keepLock ?? verifySession(config.sessionKey, readCookie(c.req.header("cookie"), COOKIE_NAME))?.lock;
  const sid = newSid();
  lock.verify(sid);
  const claims: SessionClaims = { method, sid, ...extra, ...(previous ? { lock: previous } : {}) };
  const cookie = sessionCookie(signClaims(config.sessionKey, claims), isHttps(c.env?.incoming));
  c.header("Set-Cookie", cookie, { append: true });
  return cookie;
}

/** How a signed-out browser can sign in here (the login screen asks /me). */
export function loginOptions(config: Config) {
  return { password: !config.oidcOnly, oidc: config.oidc ? { name: config.oidc.name } : null };
}

/** `localNode()` for /me, which must not wait long for a host that is down. */
const nodeOf = (host: Host, ms = 3000): Promise<string | null> =>
  Promise.race([host.pve.localNode(), new Promise<null>((resolve) => setTimeout(resolve, ms, null).unref())]);

/** Whether an OIDC flow can come back to this address (OIDC_REDIRECT_URI names one address). */
export function oidcHere(c: Ctx, config: Config): boolean {
  const fixed = config.oidc?.redirectUri;
  if (!fixed) return true;
  const host = (c.req.header("x-forwarded-host") ?? c.req.header("host"))?.split(",")[0]?.trim().toLowerCase();
  return host === fixed.host;
}

function tooMany(c: Ctx, wait: number) {
  c.header("Retry-After", String(wait));
  return fail(c, 429, "Too many failed sign-ins, try again later");
}

export function authRoutes({ config, hosts }: Deps, kit: AuthKit) {
  const app = new Hono<AppEnv>();
  const { limiter, store, challenges } = kit;
  const signIn = (c: Ctx, method: AuthMethod) => startSession(c, kit, method);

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
    const rp = relyingParty(c.req.header(), config.allowedHosts);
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
    const rp = relyingParty(c.req.header(), config.allowedHosts);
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
    c.header("Set-Cookie", sessionCookie("", isHttps(c.env?.incoming), 0));
    return c.json({ ok: true });
  });

  app.get("/me", async (c) => {
    const session = currentSession(c, config.sessionKey);
    if (!session) return c.json({ authenticated: false, login: loginOptions(config) });
    // `state` does not count as activity: /me is polled, and is the first call after a resume.
    const lock = kit.lock.state(session);
    if (lock.locked) {
      // Nothing about the hosts while locked: only what the lock screen needs.
      const rpId = requestRpId(c.req.header());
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
    const nodes = await Promise.all(hosts.list.map((h) => nodeOf(h)));
    const list = hosts.list.map((h, i) => ({
      id: h.id,
      name: h.name,
      pve: { url: h.config.pveUrl.origin, tokenId: h.config.tokenId },
      node: nodes[i] ?? null,
      protectedVmids: h.config.protectedVmids,
      features: { sensors: h.config.sshTarget !== null, nodeShell: h.nodeShell, upgrade: h.upgrades !== null, wol: h.wake !== null },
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

  return app;
}
