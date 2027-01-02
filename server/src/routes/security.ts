/**
 * Settings > Security, for a signed-in session: passkeys (add, rename, remove) and TOTP
 * (enrol, turn off, new recovery codes). Adding a factor or turning TOTP off needs the
 * password again; wrong passwords and codes count against the sign-in limiter. Where the
 * password alone no longer signs in, it does not change the factors alone either: a full
 * verification in the last 5 minutes, or a TOTP or recovery code, is needed too.
 *
 * A password that was checked and accepted is noted for the activity log (`passwordAccepted`).
 *
 * Changing credentials never ends a session by itself; "Sign out other devices" does, with the
 * same check as a change (auth/sessions.ts).
 */
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { checkCode, commit, requestIp, type AuthKit } from "../auth/kit.ts";
import { passwordLoginPolicy, relyingParty, requestRpId } from "../auth/policy.ts";
import type { StoredPasskey } from "../auth/store.ts";
import {
  RECOVERY_CODES,
  TOTP_STEP_S,
  generateRecoveryCode,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "../auth/totp.ts";
import type { AppEnv, Ctx } from "../http.ts";
import { fail, isHttps, requestHost } from "../http.ts";
import { OIDC_CALLBACK_PATH } from "../config.ts";
import type { AlertsDep } from "./alerts.ts";
import { tooMany } from "./auth.ts";
import { addAudit } from "../activity/middleware.ts";
import { claimsOf, safeEqual } from "../session.ts";

export const MAX_PASSKEYS = 50;
/** How long a TOTP secret shown for enrolment waits for its first code. */
export const TOTP_SETUP_TTL_MS = 10 * 60_000;
/** TOTP enrolments waiting for their first code, one per session, at most this many. */
export const MAX_PENDING_TOTP = 64;

/** 1-64 printable characters, trimmed; null when there is nothing usable. */
export function passkeyName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
  return name || null;
}

const publicPasskey = (p: StoredPasskey) => ({
  id: p.id,
  name: p.name,
  createdAt: p.createdAt,
  lastUsedAt: p.lastUsedAt,
  rpId: p.rpId,
  origin: p.origin,
  backedUp: p.backedUp,
});

async function newRecoveryCodes(): Promise<{ codes: string[]; salt: string; hashes: string[] }> {
  const salt = randomBytes(16).toString("base64url");
  const codes = Array.from({ length: RECOVERY_CODES }, generateRecoveryCode);
  const hashes = await Promise.all(codes.map((code) => hashRecoveryCode(code, salt)));
  return { codes, salt, hashes };
}

/**
 * Commits a change to auth.json; null, or the answer to send when it was not made. The session is
 * asked for again: it may have been signed out or locked while the body was on its way.
 */
async function save(c: Ctx, { store, sessions, lock }: AuthKit, change: Parameters<typeof commit>[1]) {
  if (!sessions.current(c.var.session)) return fail(c, 401, "unauthenticated");
  if (lock.state(c.var.session).locked) return fail(c, 423, "This device is locked");
  try {
    await commit(store, change);
    return null;
  } catch (e) {
    console.warn(`Cannot write auth.json: ${(e as Error).message}`);
    return fail(c, 500, "The server cannot save credentials: check that DATA_DIR is writable");
  }
}

/** What Settings > Security shows about OIDC: no secrets, and the rules only as counts. */
function oidcStatus(config: AuthKit["config"], c: Ctx) {
  const o = config.oidc;
  if (!o) return null;
  const host = requestHost(c.req.header(), c.env?.incoming, config.trustedProxies) ?? "";
  return {
    name: o.name,
    issuer: o.issuer.href,
    clientId: o.clientId,
    publicClient: o.clientSecret === null,
    redirectUri: o.redirectUri?.href ?? `${isHttps(c.env?.incoming, config.trustedProxies) ? "https" : "http"}://${host}${OIDC_CALLBACK_PATH}`,
    scopes: o.scopes,
    rules: { subjects: o.allowedSubjects.length, emails: o.allowedEmails.length, groups: o.allowedGroups, groupsClaim: o.groupsClaim },
    only: config.oidcOnly,
  };
}

export function securityRoutes(kit: AuthKit, alerts?: AlertsDep) {
  const { config, store, challenges, limiter, lock, sessions } = kit;
  const app = new Hono<AppEnv>();
  /** TOTP enrolments in progress, per session (sid): two tabs or devices never mix them up. */
  const pendingTotp = new Map<string, { secret: string; expires: number }>();
  const pendingKey = (c: Ctx) => c.var.session.sid;

  const readBody = async (c: Ctx) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  const passwordSignsIn = () => passwordLoginPolicy(store.data, config.require2fa) === "password";

  /** After a factor was added: what counted as verified before it may not any more. */
  const tightened = (c: Ctx, couldBefore: boolean) => {
    if (!couldBefore || passwordSignsIn()) return;
    lock.expireVerified(c.var.session.sid);
    challenges.clear("register");
    pendingTotp.clear();
  };

  const verifyFirst = (c: Ctx) => c.json({ message: "Verify it is you first", need: "verify" }, 403);

  /**
   * Checks a re-entered password, and the second factor where the password alone does not sign
   * in. Returns a response to send when it is not accepted. Where password sign-in is off
   * (OIDC_ONLY) there is no password to re-enter: a factor verified in the last few minutes
   * (sign-in, unlock) stands in for it, else 403 with `need: "verify"`.
   */
  const refusePassword = async (c: Ctx, body: Record<string, unknown>) => {
    const ip = requestIp(c, config);
    const wait = limiter.retryAfter(ip);
    if (wait > 0) return tooMany(c, wait, "Too many failed attempts, try again later");
    const recent = lock.recentlyVerified(c.var.session.sid);
    if (config.oidcOnly || !config.appPassword) return recent ? null : verifyFirst(c);
    // 403, not 401: the session is fine, and a 401 would send the app to the login screen.
    const { password, code } = body;
    if (typeof password !== "string" || !safeEqual(password, config.appPassword)) {
      limiter.fail(ip);
      return fail(c, 403, "Wrong password");
    }
    // Recorded whatever comes next: a stolen session could otherwise test guesses unseen.
    addAudit(c, { passwordAccepted: true });
    if (recent || passwordSignsIn()) return null;
    if (!store.data.totp || code === undefined || code === null || code === "") return verifyFirst(c);
    const second = await checkCode(kit, ip, code, 403);
    if (second.ok) return null;
    if (second.retryAfter !== undefined) c.header("Retry-After", String(second.retryAfter));
    return fail(c, second.status as 403 | 429, second.message);
  };

  app.get("/", (c) => {
    const { data } = store;
    return c.json({
      rpId: requestRpId(c.req.header(), c.env?.incoming, config.trustedProxies),
      method: c.var.session.method,
      require2fa: config.require2fa,
      passwordLogin: passwordLoginPolicy(data, config.require2fa),
      passkeys: data.passkeys.map(publicPasskey),
      totp: {
        enabled: data.totp !== null,
        enabledAt: data.totp?.enabledAt ?? null,
        recoveryCodesLeft: data.recovery?.hashes.length ?? 0,
      },
      user: c.var.session.email ?? c.var.session.sub ?? null,
      oidc: oidcStatus(config, c),
    });
  });

  /**
   * Every other device has to sign in again; this one gets a new cookie. Their notifications end
   * too (one could have been added with a stolen cookie): `endpoint` names this device's.
   */
  app.post("/sign-out-others", async (c) => {
    const body = await readBody(c);
    const refused = await refusePassword(c, body);
    if (refused) return refused;
    const session = c.var.session;
    // Asked again: another device may have done the same while the check ran.
    if (!sessions.current(session)) return fail(c, 401, "unauthenticated");
    const saved = sessions.endOthers(session.sid);
    const secure = isHttps(c.env?.incoming, config.trustedProxies);
    c.header("Set-Cookie", sessions.cookie(claimsOf(session), secure), { append: true });
    await saved;
    if (alerts && !("unavailable" in alerts)) {
      const keep = typeof body.endpoint === "string" ? body.endpoint : undefined;
      // The sessions are ended by now: a save that fails is not a failure of the request.
      const count = await alerts.removeOtherDevices(keep).catch((e: Error) => void console.warn(`alerts: cannot save: ${e.message}`));
      if (count) addAudit(c, { fields: { count } });
    }
    return c.json({ ok: true });
  });

  // ---- Passkeys ------------------------------------------------------------------------

  app.post("/passkeys/options", async (c) => {
    const refused = await refusePassword(c, await readBody(c));
    if (refused) return refused;
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    if (store.data.passkeys.length >= MAX_PASSKEYS) return fail(c, 409, `At most ${MAX_PASSKEYS} passkeys`);
    const { generateRegistrationOptions } = await import("@simplewebauthn/server"); // loaded on first use, see checkAssertion
    const options = await generateRegistrationOptions({
      rpName: "PocketPVE",
      rpID: rp.rpId,
      userName: "pocketpve",
      userDisplayName: `PocketPVE (${rp.rpId})`,
      userID: Buffer.from(store.data.userId, "base64url"),
      timeout: CHALLENGE_TTL_MS,
      attestationType: "none",
      // A device that already has a passkey for this host name is told so instead of adding a second.
      excludeCredentials: store.data.passkeys
        .filter((p) => p.rpId === rp.rpId)
        .map((p) => ({ id: p.id, transports: p.transports })),
      // Discoverable, so sign-in needs no user name; verified, so a passkey alone is two factors.
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    challenges.add(options.challenge, "register", rp.rpId, rp.origin, Date.now(), c.var.session.sid);
    return c.json(options);
  });

  app.post("/passkeys", async (c) => {
    const body = await readBody(c);
    const rp = relyingParty(c.req.header(), config.allowedHosts, c.env?.incoming, config.trustedProxies);
    if (typeof rp === "string") return fail(c, 400, rp);
    const response = body.response as RegistrationResponseJSON | undefined;
    const challenge = clientChallenge(response);
    const entry = challenge ? challenges.take(challenge, "register", rp.rpId, c.var.session.sid) : null;
    if (!challenge || !entry || entry.origin !== rp.origin) return fail(c, 400, "The passkey request expired. Try again.");
    const { verifyRegistrationResponse } = await import("@simplewebauthn/server");
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response: response!,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        requireUserVerification: true,
      });
    } catch (e) {
      return fail(c, 400, `The passkey could not be verified: ${(e as Error).message}`);
    }
    if (!verified.verified) return fail(c, 400, "The passkey could not be verified");
    const { credential, credentialBackedUp } = verified.registrationInfo;
    if (store.passkey(credential.id)) return fail(c, 409, "This passkey is already registered");
    const { owner, ownerAt = 0 } = c.var.session;
    const passkey: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports ?? [],
      rpId: rp.rpId,
      origin: rp.origin,
      name: passkeyName(body.name) ?? "Passkey",
      createdAt: Date.now(),
      lastUsedAt: null,
      backedUp: credentialBackedUp,
      // When the provider last vouched for them: adding a passkey is no new word from it.
      ...(owner ? { owner, ownerConfirmedAt: ownerAt } : {}),
    };
    const couldBefore = passwordSignsIn();
    const failed = await save(c, kit, (d) => {
      const old = d.passkeys;
      d.passkeys = [...old, passkey];
      return () => void (d.passkeys = old);
    });
    if (failed) return failed;
    tightened(c, couldBefore);
    return c.json(publicPasskey(passkey));
  });

  app.post("/passkeys/:id/rename", async (c) => {
    const name = passkeyName((await readBody(c)).name);
    if (!name) return fail(c, 400, "Give the passkey a name", { name: "1 to 64 characters" });
    const id = c.req.param("id");
    if (!store.passkey(id)) return fail(c, 404, "No such passkey");
    const failed = await save(c, kit, (d) => {
      const p = d.passkeys.find((x) => x.id === id);
      if (!p) return () => {};
      const old = p.name;
      p.name = name;
      return () => void (p.name = old);
    });
    if (failed) return failed;
    return c.json({ ok: true });
  });

  /** Removing a passkey can lock its owner out: a recent verification, or the password again. */
  app.post("/passkeys/:id/delete", async (c) => {
    const body = await readBody(c);
    const id = c.req.param("id");
    const passkey = store.passkey(id);
    if (!passkey) return fail(c, 404, "No such passkey");
    addAudit(c, { fields: { name: passkey.name } });
    if (!lock.recentlyVerified(c.var.session.sid)) {
      const refused = await refusePassword(c, body);
      if (refused) return refused;
    }
    const failed = await save(c, kit, (d) => {
      const old = d.passkeys;
      d.passkeys = old.filter((p) => p.id !== id);
      return () => void (d.passkeys = old);
    });
    if (failed) return failed;
    return c.json({ ok: true });
  });

  // ---- TOTP ----------------------------------------------------------------------------

  /** Starts enrolment: a new secret, kept in memory until a code from it is entered. */
  app.post("/totp/setup", async (c) => {
    const refused = await refusePassword(c, await readBody(c));
    if (refused) return refused;
    if (store.data.totp) return fail(c, 409, "Two-factor codes are already on. Turn them off first to start again.");
    const secret = generateTotpSecret();
    for (const [k, p] of pendingTotp) if (p.expires <= Date.now()) pendingTotp.delete(k);
    const key = pendingKey(c);
    pendingTotp.delete(key);
    // Full of live enrolments: the oldest gives way (a Map keeps insertion order).
    while (pendingTotp.size >= MAX_PENDING_TOTP) pendingTotp.delete(pendingTotp.keys().next().value!);
    pendingTotp.set(key, { secret, expires: Date.now() + TOTP_SETUP_TTL_MS });
    const account = requestRpId(c.req.header(), c.env?.incoming, config.trustedProxies) ?? "pocketpve";
    return c.json({ secret, uri: otpauthUri(secret, account), period: TOTP_STEP_S });
  });

  /** Finishes enrolment with a code from the new secret; answers the recovery codes, once. */
  app.post("/totp/enable", async (c) => {
    const ip = requestIp(c, config);
    const code = (await readBody(c)).code;
    const wait = limiter.retryAfter(ip);
    if (wait > 0) return tooMany(c, wait, "Too many failed attempts, try again later");
    const pending = pendingTotp.get(pendingKey(c));
    if (!pending || pending.expires <= Date.now()) return fail(c, 409, "Start the setup again: the code expired");
    if (store.data.totp) return fail(c, 409, "Two-factor codes are already on");
    const step = typeof code === "string" ? verifyTotp(pending.secret, code, null) : null;
    if (step === null) {
      limiter.fail(ip);
      return fail(c, 400, "That code is not right. Check the time on your phone and try the newest code.", { code: "Wrong code" });
    }
    // TOTP is on now: every other enrolment in progress is moot.
    pendingTotp.clear();
    const { codes, salt, hashes } = await newRecoveryCodes();
    const couldBefore = passwordSignsIn();
    let late = false;
    const failed = await save(c, kit, (d) => {
      const { totp, recovery } = d;
      // Another device may have finished its own setup while the codes were made.
      if (totp) {
        late = true;
        return () => {};
      }
      d.totp = { secret: pending.secret, enabledAt: Date.now(), lastCounter: step };
      d.recovery = { salt, hashes, createdAt: Date.now() };
      return () => void Object.assign(d, { totp, recovery });
    });
    if (failed) {
      // Nothing was turned on: the secret in the authenticator app stays good for another try.
      if (!pendingTotp.has(pendingKey(c))) pendingTotp.set(pendingKey(c), pending);
      return failed;
    }
    if (late) return fail(c, 409, "Two-factor codes are already on");
    tightened(c, couldBefore);
    return c.json({ recoveryCodes: codes });
  });

  app.post("/totp/disable", async (c) => {
    const refused = await refusePassword(c, await readBody(c));
    if (refused) return refused;
    pendingTotp.clear();
    const failed = await save(c, kit, (d) => {
      const { totp, recovery } = d;
      d.totp = null;
      d.recovery = null;
      return () => void Object.assign(d, { totp, recovery });
    });
    if (failed) return failed;
    return c.json({ ok: true });
  });

  /** A new set of recovery codes; the old ones stop working. */
  app.post("/totp/recovery-codes", async (c) => {
    const refused = await refusePassword(c, await readBody(c));
    if (refused) return refused;
    if (!store.data.totp) return fail(c, 409, "Two-factor codes are off");
    const { codes, salt, hashes } = await newRecoveryCodes();
    const failed = await save(c, kit, (d) => {
      const { recovery } = d;
      d.recovery = { salt, hashes, createdAt: Date.now() };
      return () => void (d.recovery = recovery);
    });
    if (failed) return failed;
    return c.json({ recoveryCodes: codes });
  });

  return app;
}
