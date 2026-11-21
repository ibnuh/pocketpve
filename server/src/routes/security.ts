/**
 * Settings > Security, for a signed-in session: passkeys (add, rename, remove) and TOTP
 * (enrol, turn off, new recovery codes). Adding a factor or turning TOTP off needs the
 * password again; wrong passwords and codes count against the sign-in limiter.
 *
 * Changing credentials never ends a session: sessions are stateless cookies signed with a key
 * derived from SESSION_SECRET and APP_PASSWORD only. Change one of those to sign everyone out.
 */
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { generateRegistrationOptions, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { CHALLENGE_TTL_MS, clientChallenge } from "../auth/challenges.ts";
import { commit, requestIp, type AuthKit } from "../auth/kit.ts";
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
import { fail, isHttps } from "../http.ts";
import { OIDC_CALLBACK_PATH } from "../config.ts";
import { addAudit } from "../activity/middleware.ts";
import { safeEqual } from "../session.ts";

export const MAX_PASSKEYS = 50;
/** How long a TOTP secret shown for enrolment waits for its first code. */
export const TOTP_SETUP_TTL_MS = 10 * 60_000;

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

function writeFailed(c: Ctx, e: unknown) {
  console.warn(`Cannot write auth.json: ${(e as Error).message}`);
  return fail(c, 500, "The server cannot save credentials: check that DATA_DIR is writable");
}

/** What Settings > Security shows about OIDC: no secrets, and the rules only as counts. */
function oidcStatus(config: AuthKit["config"], c: Ctx) {
  const o = config.oidc;
  if (!o) return null;
  const host = (c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "").split(",")[0]!.trim();
  return {
    name: o.name,
    issuer: o.issuer.href,
    clientId: o.clientId,
    publicClient: o.clientSecret === null,
    redirectUri: o.redirectUri?.href ?? `${isHttps(c.env?.incoming) ? "https" : "http"}://${host}${OIDC_CALLBACK_PATH}`,
    scopes: o.scopes,
    rules: { subjects: o.allowedSubjects.length, emails: o.allowedEmails.length, groups: o.allowedGroups, groupsClaim: o.groupsClaim },
    only: config.oidcOnly,
  };
}

export function securityRoutes(kit: AuthKit) {
  const { config, store, challenges, limiter } = kit;
  const app = new Hono<AppEnv>();
  let pendingTotp: { secret: string; expires: number } | null = null;

  const readBody = async (c: Ctx) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  /** Checks a re-entered password. Returns a response to send when it is not accepted. */
  const refusePassword = (c: Ctx, password: unknown) => {
    const ip = requestIp(c, config);
    const wait = limiter.retryAfter(ip);
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return fail(c, 429, "Too many failed attempts, try again later");
    }
    // 403, not 401: the session is fine, and a 401 would send the app to the login screen.
    if (typeof password !== "string" || !safeEqual(password, config.appPassword)) {
      limiter.fail(ip);
      return fail(c, 403, "Wrong password");
    }
    return null;
  };

  app.get("/", (c) => {
    const { data } = store;
    return c.json({
      rpId: requestRpId(c.req.header()),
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

  // ---- Passkeys ------------------------------------------------------------------------

  app.post("/passkeys/options", async (c) => {
    const body = await readBody(c);
    const refused = refusePassword(c, body.password);
    if (refused) return refused;
    const rp = relyingParty(c.req.header(), config.allowedHosts);
    if (typeof rp === "string") return fail(c, 400, rp);
    if (store.data.passkeys.length >= MAX_PASSKEYS) return fail(c, 409, `At most ${MAX_PASSKEYS} passkeys`);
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
    challenges.add(options.challenge, "register", rp.rpId, rp.origin);
    return c.json(options);
  });

  app.post("/passkeys", async (c) => {
    const body = await readBody(c);
    const rp = relyingParty(c.req.header(), config.allowedHosts);
    if (typeof rp === "string") return fail(c, 400, rp);
    const response = body.response as RegistrationResponseJSON | undefined;
    const challenge = clientChallenge(response);
    const entry = challenge ? challenges.take(challenge, "register", rp.rpId) : null;
    if (!challenge || !entry || entry.origin !== rp.origin) return fail(c, 400, "The passkey request expired. Try again.");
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
    };
    try {
      await commit(store, (d) => void d.passkeys.push(passkey));
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json(publicPasskey(passkey));
  });

  app.post("/passkeys/:id/rename", async (c) => {
    const name = passkeyName((await readBody(c)).name);
    if (!name) return fail(c, 400, "Give the passkey a name", { name: "1 to 64 characters" });
    const id = c.req.param("id");
    if (!store.passkey(id)) return fail(c, 404, "No such passkey");
    try {
      await commit(store, (d) => {
        const p = d.passkeys.find((x) => x.id === id);
        if (p) p.name = name;
      });
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json({ ok: true });
  });

  app.post("/passkeys/:id/delete", async (c) => {
    const id = c.req.param("id");
    const passkey = store.passkey(id);
    if (!passkey) return fail(c, 404, "No such passkey");
    addAudit(c, { fields: { name: passkey.name } });
    try {
      await commit(store, (d) => void (d.passkeys = d.passkeys.filter((p) => p.id !== id)));
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json({ ok: true });
  });

  // ---- TOTP ----------------------------------------------------------------------------

  /** Starts enrolment: a new secret, kept in memory until a code from it is entered. */
  app.post("/totp/setup", async (c) => {
    const refused = refusePassword(c, (await readBody(c)).password);
    if (refused) return refused;
    if (store.data.totp) return fail(c, 409, "Two-factor codes are already on. Turn them off first to start again.");
    const secret = generateTotpSecret();
    pendingTotp = { secret, expires: Date.now() + TOTP_SETUP_TTL_MS };
    const account = requestRpId(c.req.header()) ?? "pocketpve";
    return c.json({ secret, uri: otpauthUri(secret, account), period: TOTP_STEP_S });
  });

  /** Finishes enrolment with a code from the new secret; answers the recovery codes, once. */
  app.post("/totp/enable", async (c) => {
    const ip = requestIp(c, config);
    const code = (await readBody(c)).code;
    const wait = limiter.retryAfter(ip);
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return fail(c, 429, "Too many failed attempts, try again later");
    }
    const pending = pendingTotp;
    if (!pending || pending.expires <= Date.now()) return fail(c, 409, "Start the setup again: the code expired");
    if (store.data.totp) return fail(c, 409, "Two-factor codes are already on");
    const step = typeof code === "string" ? verifyTotp(pending.secret, code, null) : null;
    if (step === null) {
      limiter.fail(ip);
      return fail(c, 400, "That code is not right. Check the time on your phone and try the newest code.", { code: "Wrong code" });
    }
    pendingTotp = null;
    const { codes, salt, hashes } = await newRecoveryCodes();
    try {
      await commit(store, (d) => {
        d.totp = { secret: pending.secret, enabledAt: Date.now(), lastCounter: step };
        d.recovery = { salt, hashes, createdAt: Date.now() };
      });
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json({ recoveryCodes: codes });
  });

  app.post("/totp/disable", async (c) => {
    const refused = refusePassword(c, (await readBody(c)).password);
    if (refused) return refused;
    pendingTotp = null;
    try {
      await commit(store, (d) => {
        d.totp = null;
        d.recovery = null;
      });
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json({ ok: true });
  });

  /** A new set of recovery codes; the old ones stop working. */
  app.post("/totp/recovery-codes", async (c) => {
    const refused = refusePassword(c, (await readBody(c)).password);
    if (refused) return refused;
    if (!store.data.totp) return fail(c, 409, "Two-factor codes are off");
    const { codes, salt, hashes } = await newRecoveryCodes();
    try {
      await commit(store, (d) => void (d.recovery = { salt, hashes, createdAt: Date.now() }));
    } catch (e) {
      return writeFailed(c, e);
    }
    return c.json({ recoveryCodes: codes });
  });

  return app;
}
