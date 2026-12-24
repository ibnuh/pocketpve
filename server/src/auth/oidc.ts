/**
 * OpenID Connect sign-in (Authorization Code flow with PKCE), on top of `openid-client`.
 *
 * - Discovery is lazy (the first sign-in), so a provider that is down does not stop the
 *   server, and is retried after a failure. It is refreshed once a day.
 * - The ID token's signature is checked against the provider's JWKS
 *   (`enableNonRepudiationChecks`; by default openid-client trusts TLS for tokens that come
 *   straight from the token endpoint). openid-client caches the key set for up to 5 minutes
 *   and fetches it again for an unknown `kid` once the copy is a minute old (key rotation).
 * - iss, aud, azp, exp, iat (30 s of clock skew), nonce, state and the PKCE verifier are
 *   checked by openid-client; `auth_time` too when a fresh login is asked for (unlock).
 * - The userinfo endpoint is asked when the ID token lacks the e-mail or the groups claim.
 *
 * State, nonce and PKCE verifier travel in a short-lived signed cookie (`pp_oidc`), never in
 * server memory: a restart in the middle of a sign-in just means trying again.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import * as client from "openid-client";
import { logSafe } from "../activity/redact.ts";
import type { OidcConfig } from "../config.ts";
import { OIDC_VOUCH_TTL_S, type OidcIdentity } from "../session.ts";
import type { StoredPasskey } from "./store.ts";

export const TX_COOKIE = "pp_oidc";
export const TX_TTL_S = 10 * 60;
const TX_PATH = "/api/auth/oidc";
/** Allowed clock difference with the provider, for exp, iat and auth_time. */
export const CLOCK_SKEW_S = 30;
/** `max_age` of an ordinary sign-in: any login will do, but it makes the provider say when it was. */
export const ANY_AGE_S = 10 * 365 * 24 * 3600;
const REDISCOVER_MS = 24 * 3600_000;
const RETRY_DISCOVERY_MS = 10_000;

export type OidcPurpose = "signin" | "unlock";

/** What the transaction cookie carries between the redirect to the provider and the callback. */
export interface OidcTx {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  purpose: OidcPurpose;
  /** Unlock: the session (sid) being unlocked. */
  sid?: string;
  /** Unlock of an OIDC session: the subject that must come back. */
  sub?: string;
  /** The app lock of the session that started the flow (minutes): a sign-in keeps it. */
  lock?: number;
  /** A fresh login at the provider was asked for (prompt=login, max_age=0). */
  fresh?: boolean;
  /** When the flow started (epoch s). */
  iat: number;
}

export interface OidcUser {
  sub: string;
  email?: string;
  emailVerified: boolean;
  /** A name to show: preferred_username, name or the e-mail. */
  name?: string;
  groups: string[];
  /** When the user last authenticated at the provider (epoch s), if it said. */
  authTime?: number;
}

/** A sign-in that failed, with a short code for the login screen. */
export class OidcError extends Error {
  code: "denied" | "failed" | "unavailable" | "expired";
  /** The user, when the provider vouched for one before the refusal (for the activity log). */
  user?: OidcUser;
  constructor(code: OidcError["code"], message: string, user?: OidcUser) {
    super(message);
    this.code = code;
    if (user) this.user = user;
  }
}

// ---- Transaction cookie ----------------------------------------------------------------------

/** A key of its own, so a transaction cookie can never pass as a session cookie (or back). */
const txKey = (sessionKey: string) => createHmac("sha256", sessionKey).update("pocketpve-oidc-tx").digest();
const txMac = (sessionKey: string, payload: string) => createHmac("sha256", txKey(sessionKey)).update(payload).digest();

export function signTx(sessionKey: string, tx: OidcTx): string {
  const payload = Buffer.from(JSON.stringify({ k: "oidc-tx", ...tx })).toString("base64url");
  return `${payload}.${txMac(sessionKey, payload).toString("base64url")}`;
}

export function verifyTx(sessionKey: string, token: string | undefined, now = Math.floor(Date.now() / 1000)): OidcTx | null {
  if (!token || token.length > 4096) return null;
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, "base64url");
  if (given.toString("base64url") !== sig) return null; // one spelling only, as for the session cookie
  const expected = txMac(sessionKey, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const t = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<OidcTx> & { k?: unknown };
    if (t.k !== "oidc-tx" || typeof t.iat !== "number" || t.iat > now + 60 || now - t.iat > TX_TTL_S) return null;
    if (typeof t.state !== "string" || typeof t.nonce !== "string" || typeof t.verifier !== "string" || typeof t.redirectUri !== "string") return null;
    if (t.purpose !== "signin" && t.purpose !== "unlock") return null;
    return {
      state: t.state,
      nonce: t.nonce,
      verifier: t.verifier,
      redirectUri: t.redirectUri,
      purpose: t.purpose,
      iat: t.iat,
      ...(typeof t.sid === "string" ? { sid: t.sid } : {}),
      ...(typeof t.sub === "string" ? { sub: t.sub } : {}),
      ...(typeof t.lock === "number" ? { lock: t.lock } : {}),
      ...(t.fresh === true ? { fresh: true } : {}),
    };
  } catch {
    return null;
  }
}

/** The transaction cookie: Lax (the provider's redirect back is a cross-site navigation). */
export function txCookie(value: string, secure: boolean, maxAge = TX_TTL_S): string {
  return `${TX_COOKIE}=${value}; Path=${TX_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

// ---- Access rules ------------------------------------------------------------------------------

/** Why this user may not sign in, or null when one of the rules lets them in. */
export function accessRefusal(cfg: Pick<OidcConfig, "allowedSubjects" | "allowedEmails" | "allowedGroups">, user: OidcUser): string | null {
  if (cfg.allowedSubjects.includes(user.sub)) return null;
  if (user.email && user.emailVerified && cfg.allowedEmails.includes(user.email.toLowerCase())) return null;
  if (user.groups.some((g) => cfg.allowedGroups.includes(g))) return null;
  return "This account is not allowed to sign in to PocketPVE";
}

/** What a session and the passkeys added from it keep about a user, to apply the rules again. */
export function identityOf(cfg: Pick<OidcConfig, "allowedGroups">, user: OidcUser): OidcIdentity {
  return {
    sub: user.sub,
    ...(user.email && user.emailVerified ? { email: user.email } : {}),
    groups: user.groups.filter((g) => cfg.allowedGroups.includes(g)),
  };
}

/** Why a passkey added (or an agent token made) by this user no longer works, or null. Without OIDC or an owner it does. */
export function ownerRefusal(cfg: OidcConfig | null, owner: OidcIdentity | undefined): string | null {
  if (!cfg || !owner || !accessRefusal(cfg, { ...owner, emailVerified: true })) return null;
  return "This passkey was added by an account that is no longer allowed to sign in";
}

/** When the provider last vouched for this passkey's owner (epoch s). */
export const ownerConfirmedAt = (p: Pick<StoredPasskey, "ownerConfirmedAt" | "createdAt">): number => p.ownerConfirmedAt ?? Math.floor(p.createdAt / 1000);

/**
 * Why a passkey may not sign in or unlock for its owner, or null. The rules are applied to what
 * was stored about them, which says nothing about someone removed at the provider only: the
 * provider has to have vouched for them within `OIDC_VOUCH_TTL_S`, and since "Sign out other
 * devices" (`signedOutAt`, 0 when never).
 */
export function passkeyOwnerRefusal(
  cfg: OidcConfig | null,
  passkey: Pick<StoredPasskey, "owner" | "ownerConfirmedAt" | "createdAt">,
  signedOutAt: number,
  now = Math.floor(Date.now() / 1000),
): string | null {
  if (!cfg || !passkey.owner) return null;
  const refusal = ownerRefusal(cfg, passkey.owner);
  if (refusal) return refusal;
  const at = ownerConfirmedAt(passkey);
  // A time from the future is from a clock that was set back since: it proves nothing.
  return at > signedOutAt && at + OIDC_VOUCH_TTL_S > now && at <= now + 60 ? null : `Sign in with ${cfg.name} once to use this passkey again`;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** The groups claim, a list or (some providers) one string. */
function groupsOf(v: unknown): string[] | undefined {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((g): g is string => typeof g === "string");
  return undefined;
}

// ---- Client ------------------------------------------------------------------------------------

export interface OidcClientOptions {
  /** Seconds per request to the provider. */
  timeoutS?: number;
}

export class OidcClient {
  readonly cfg: OidcConfig;
  private discovered: { at: number; config: Promise<client.Configuration> } | null = null;
  private timeoutS: number;

  constructor(cfg: OidcConfig, opts: OidcClientOptions = {}) {
    this.cfg = cfg;
    this.timeoutS = opts.timeoutS ?? 10;
  }

  /** The provider's configuration, discovered on first use. */
  configuration(now = Date.now()): Promise<client.Configuration> {
    const d = this.discovered;
    if (d && now - d.at < REDISCOVER_MS) return d.config;
    const { issuer, clientId, clientSecret } = this.cfg;
    const local = issuer.protocol === "http:";
    const config = client
      .discovery(
        issuer,
        clientId,
        { [client.clockTolerance]: CLOCK_SKEW_S },
        clientSecret ? client.ClientSecretBasic(clientSecret) : client.None(),
        {
          timeout: this.timeoutS,
          // Plain http only for a loopback issuer (config.ts refuses any other).
          execute: [...(local ? [client.allowInsecureRequests] : []), client.enableNonRepudiationChecks],
        },
      )
      .then((c) => {
        c.timeout = this.timeoutS;
        return c;
      });
    this.discovered = { at: now, config };
    // A failed discovery is tried again on a later sign-in (after a short pause).
    config.catch(() => {
      if (this.discovered?.config === config) this.discovered = { at: now - REDISCOVER_MS + RETRY_DISCOVERY_MS, config };
    });
    return config;
  }

  /** The URL to send the browser to. `fresh` asks the provider for a new login (unlock). */
  async authorizationUrl(tx: OidcTx, fresh: boolean): Promise<URL> {
    let config: client.Configuration;
    try {
      config = await this.configuration();
    } catch (e) {
      throw new OidcError("unavailable", `OIDC discovery failed: ${(e as Error).message}`);
    }
    return client.buildAuthorizationUrl(config, {
      redirect_uri: tx.redirectUri,
      scope: this.cfg.scopes,
      response_type: "code",
      code_challenge: await client.calculatePKCECodeChallenge(tx.verifier),
      code_challenge_method: "S256",
      state: tx.state,
      nonce: tx.nonce,
      ...(fresh ? { prompt: "login", max_age: "0" } : { max_age: String(ANY_AGE_S) }),
    });
  }

  /**
   * Redeems the code from the callback query and returns the user it is for, after every
   * check. Throws an `OidcError`.
   */
  async finish(tx: OidcTx, query: URLSearchParams, fresh: boolean): Promise<OidcUser> {
    const error = query.get("error");
    if (error) throw new OidcError(error === "access_denied" ? "denied" : "failed", `The provider answered ${logSafe(error, 64)}`);
    let config: client.Configuration;
    try {
      config = await this.configuration();
    } catch (e) {
      throw new OidcError("unavailable", `OIDC discovery failed: ${(e as Error).message}`);
    }
    // The URL the provider redirected to, rebuilt from what we sent (not from the request,
    // which may have come through a proxy under another address).
    const current = new URL(tx.redirectUri);
    current.search = query.toString();
    let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
    try {
      tokens = await client.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: tx.verifier,
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
        // max_age=0 was asked for: auth_time must be within the clock skew of now.
        ...(fresh ? { maxAge: 0 } : {}),
      });
    } catch (e) {
      const err = e as Error & { code?: string };
      const unreachable = err.name === "TimeoutError" || err.name === "AbortError" || /fetch failed|ECONNREFUSED/i.test(`${err.message} ${String((err as { cause?: unknown }).cause ?? "")}`);
      throw new OidcError(unreachable ? "unavailable" : "failed", `OIDC token check failed: ${err.message}`);
    }
    const claims = tokens.claims();
    if (!claims) throw new OidcError("failed", "The provider sent no ID token");
    let merged: Record<string, unknown> = { ...claims };
    const { groupsClaim } = this.cfg;
    if ((merged.email === undefined || merged[groupsClaim] === undefined) && config.serverMetadata().userinfo_endpoint) {
      try {
        // The subject must match the ID token's (fetchUserInfo checks it).
        const info = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
        merged = { ...info, ...claims };
      } catch (e) {
        console.warn(`OIDC userinfo failed: ${(e as Error).message}`);
      }
    }
    const email = str(merged.email);
    const user: OidcUser = {
      sub: claims.sub,
      emailVerified: merged.email_verified === true,
      groups: groupsOf(merged[groupsClaim]) ?? [],
      ...(email ? { email } : {}),
    };
    const name = str(merged.preferred_username) ?? str(merged.name) ?? email;
    if (name) user.name = name;
    if (typeof claims.auth_time === "number") user.authTime = claims.auth_time;
    return user;
  }
}
