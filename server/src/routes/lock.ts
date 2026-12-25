/**
 * The app lock (`/api/lock/*`, see auth/applock.ts). These routes answer a locked session
 * too: they are how it unlocks. Every other API route answers it 423.
 *
 * - `POST /lock`: lock now.
 * - `POST /passkey/options`, then `POST /unlock` with `{ response }`: unlock with a passkey
 *   (user verification required). Or `POST /unlock` with `{ password, code? }`.
 *   OIDC unlocks through `/api/auth/oidc/start?purpose=unlock`.
 * - `POST /settings` with `{ minutes }` (0 = off, or 1, 5, 15, 60): re-signs the cookie.
 *   Turning the lock off or making it longer needs a factor verified in the last 5 minutes
 *   (403 with `need: "verify"` otherwise; an unlock while unlocked counts).
 *
 * Wrong passwords, codes and passkeys count against the sign-in limiter and answer 403
 * (the session itself is fine; 401 would send the app to the login screen).
 */
import { Hono } from "hono";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { checkPassword, requestIp, saveQuietly, type AuthKit } from "../auth/kit.ts";
import { passkeyOwnerRefusal } from "../auth/oidc.ts";
import { passkeyAddressRefusal, relyingParty } from "../auth/policy.ts";
import type { AppEnv, Ctx } from "../http.ts";
import { fail, isHttps } from "../http.ts";
import { LOCK_MINUTES, claimsOf, newSid, type Session } from "../session.ts";
import { addAudit } from "../activity/middleware.ts";
import { logSafe } from "../activity/redact.ts";
import { currentSession, keepLock } from "./auth.ts";

export function lockRoutes(kit: AuthKit) {
  const { config, lock, limiter, store, challenges } = kit;
  const app = new Hono<AppEnv>();

  const tooMany = (c: Ctx, wait: number, message = "Too many failed attempts, try again later") => {
    c.header("Retry-After", String(wait));
    return fail(c, 429, message);
  };

  app.use(async (c, next) => {
    const session = currentSession(c, kit);
    if (!session) return fail(c, 401, "unauthenticated");
    c.set("session", session);
    await next();
  });

  app.post("/lock", (c) => {
    const session = c.var.session;
    if (!session.lock || !session.sid) return fail(c, 409, "The app lock is off on this device");
    lock.lock(session.sid);
    return c.json(lock.state(session));
  });

  app.post("/passkey/options", async (c) => {
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      userVerification: "required",
      timeout: CHALLENGE_TTL_MS,
      allowCredentials: store.data.passkeys.filter((p) => p.rpId === rp.rpId).map((p) => ({ id: p.id, transports: p.transports as never })),
    });
    challenges.add(options.challenge, "unlock", rp.rpId, rp.origin, Date.now(), c.var.session.sid ?? "");
    return c.json(options);
  });

  /** Checks a passkey assertion; null when it passed, else the refusal to send. */
  async function refusePasskey(c: Ctx, response: AuthenticationResponseJSON | undefined, ip: string) {
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const counted = limiter.fail(ip);
    const challenge = clientChallenge(response);
    const entry = challenge ? challenges.take(challenge, "unlock", rp.rpId) : null;
    if (!challenge || !entry || entry.origin !== rp.origin) return fail(c, 403, "The passkey request expired. Try again.");
    const passkey = typeof response?.id === "string" ? store.passkey(response.id) : undefined;
    if (!passkey || passkey.rpId !== rp.rpId) return fail(c, 403, "This passkey is not registered for this address");
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response: response!,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        credential: { id: passkey.id, publicKey: Buffer.from(passkey.publicKey, "base64url"), counter: passkey.counter, transports: passkey.transports as never },
        requireUserVerification: true,
      });
    } catch (e) {
      console.warn(`passkey unlock refused: ${logSafe((e as Error).message)}`);
      return fail(c, 403, "The passkey could not be verified");
    }
    if (!verified.verified) return fail(c, 403, "The passkey could not be verified");
    const refusal = passkeyAddressRefusal(passkey, rp, config.allowedHosts) ?? passkeyOwnerRefusal(config.oidc, passkey, kit.sessions.othersSignedOutAt());
    if (refusal) return fail(c, 403, refusal);
    limiter.forgive(ip, counted);
    passkey.counter = verified.authenticationInfo.newCounter;
    passkey.lastUsedAt = Date.now();
    passkey.backedUp = verified.authenticationInfo.credentialBackedUp;
    saveQuietly(store);
    return null;
  }

  app.post("/unlock", async (c) => {
    const session = c.var.session;
    if (!session.sid) return fail(c, 409, "This session has no id: sign out and in again");
    const ip = requestIp(c, config);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { password?: unknown; code?: unknown; response?: unknown };
    const wait = limiter.retryAfter(ip);
    if (wait > 0) return tooMany(c, wait);
    if (body.response !== undefined) {
      addAudit(c, { fields: { method: "passkey" } });
      const refused = await refusePasskey(c, body.response as AuthenticationResponseJSON, ip);
      if (refused) return refused;
    } else {
      addAudit(c, { fields: { method: body.code ? "password+2fa" : "password" } });
      const result = await checkPassword(kit, ip, body, 403);
      if ("need" in result) return c.json({ ok: false, need: "totp" });
      if (!result.ok) return result.status === 429 ? tooMany(c, result.retryAfter ?? 60, result.message) : fail(c, result.status, result.message);
    }
    lock.verify(session.sid);
    return c.json({ ok: true, ...lock.state(session) });
  });

  app.post("/settings", async (c) => {
    const session = c.var.session;
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { minutes?: unknown };
    const minutes = body.minutes === 0 || body.minutes === null ? 0 : typeof body.minutes === "number" && LOCK_MINUTES.includes(body.minutes) ? body.minutes : -1;
    if (minutes < 0) return fail(c, 400, `minutes must be 0 (off) or one of ${LOCK_MINUTES.join(", ")}`, { minutes: "Not a lock time" });
    addAudit(c, { fields: { minutes } });
    if (lock.state(session).locked) return fail(c, 423, "This device is locked");
    // Asked again: it may have been signed out while the body was on its way, and the new
    // cookie below would bring it back.
    if (!kit.sessions.current(session)) return fail(c, 401, "unauthenticated");
    // Read now, not from the session as it was before the body arrived: a request held open
    // could otherwise undo a lock set meanwhile. No await from here to `lock.start`.
    const current = lock.chosen(session.sid) ?? session.lock ?? 0;
    // Weaker (off, or longer) needs a recent verification; stronger does not.
    const weaker = current > 0 && (minutes === 0 || minutes > current);
    if (weaker && !lock.recentlyVerified(session.sid)) return c.json({ message: "Verify it is you first", need: "verify" }, 403);
    // A cookie from before session ids existed gets one: the lock is kept per sid.
    const next: Session = { ...session, sid: session.sid ?? newSid() };
    if (minutes) next.lock = minutes;
    else delete next.lock;
    lock.start(next.sid!, minutes);
    kit.sessions.noteLock(next.sid!, minutes > 0);
    const secure = isHttps(c.env?.incoming, config.trustedProxies);
    c.header("Set-Cookie", kit.sessions.cookie(claimsOf(next), secure), { append: true });
    keepLock(c, config.sessionKey, next.lock, secure);
    return c.json(lock.state(next));
  });

  return app;
}
