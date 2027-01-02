/**
 * What the sign-in and security routes share: the credential store, the WebAuthn challenges,
 * the one failure limiter (password, TOTP, recovery codes, passkeys and re-entered passwords
 * all count against it), and the second-factor check.
 */
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { logSafe } from "../activity/redact.ts";
import type { Config } from "../config.ts";
import type { Ctx } from "../http.ts";
import type { OidcIdentity } from "../session.ts";
import { clientIp } from "../http.ts";
import { LoginLimiter, safeEqual } from "../session.ts";
import { AppLock } from "./applock.ts";
import { ChallengeStore } from "./challenges.ts";
import { OidcClient } from "./oidc.ts";
import { Sessions } from "./sessions.ts";
import type { AuthData, AuthStore, StoredPasskey } from "./store.ts";
import { passwordLoginPolicy, type RelyingParty } from "./policy.ts";
import { hashRecoveryCode, looksLikeTotp, matchHash, verifyTotp } from "./totp.ts";

/** Wrong TOTP codes after the right password, from all addresses together, per window. */
export const TOTP_FAILURES_MAX = 10;
export const TOTP_FAILURES_WINDOW_MS = 15 * 60_000;
const ALL = "all";

/** Passkey sign-in options one client address may ask for per minute. */
export const PASSKEY_OPTIONS_PER_MINUTE = 30;

export interface AuthKit {
  config: Config;
  store: AuthStore;
  challenges: ChallengeStore;
  limiter: LoginLimiter;
  /**
   * Wrong TOTP codes whatever the address: six digits could otherwise be searched from many
   * addresses at once. There is deliberately no such limit on passwords (anyone could then
   * lock the owner out), nor on recovery codes (about 59 bits each, too many to guess),
   * passkeys or OIDC, so the owner can always get in.
   */
  totpLimiter: LoginLimiter;
  /**
   * Requests for passkey sign-in options, per client address. That endpoint is open to anyone:
   * far more than a person needs, far fewer than a flood. Kept apart from `limiter`, so asking
   * for options never blocks a sign-in.
   */
  optionsLimiter: LoginLimiter;
  /** The app lock of every session (in memory). */
  lock: AppLock;
  /** Which session cookies still count, and the signing of new ones. */
  sessions: Sessions;
  /** OpenID Connect, when OIDC_ISSUER is set. */
  oidc: OidcClient | null;
}

export function createAuthKit(config: Config, store: AuthStore, lock = new AppLock(), sessions = Sessions.memory(config.sessionKey, config.oidc !== null)): AuthKit {
  return {
    config,
    store,
    challenges: new ChallengeStore(),
    limiter: new LoginLimiter(),
    totpLimiter: new LoginLimiter(TOTP_FAILURES_MAX, TOTP_FAILURES_WINDOW_MS),
    optionsLimiter: new LoginLimiter(PASSKEY_OPTIONS_PER_MINUTE, 60_000),
    lock,
    sessions,
    oidc: config.oidc ? new OidcClient(config.oidc) : null,
  };
}

export function requestIp(c: Ctx, config: Config): string {
  const incoming = c.env?.incoming;
  return clientIp(incoming?.socket?.remoteAddress, incoming?.headers["x-forwarded-for"], config.trustedProxies);
}

/** Saves the store. A failure is logged, not thrown: used where the change must stand anyway. */
export function saveQuietly(store: AuthStore): void {
  store.save().catch((e: unknown) => console.warn(`Cannot write ${store.file}: ${(e as Error).message}`));
}

/**
 * The provider just vouched for this user: their passkeys keep what it says about them now, and
 * work again after "Sign out other devices". A failed save does not fail the sign-in.
 */
export function confirmOwner(kit: AuthKit, owner: OidcIdentity, at: number): void {
  kit.sessions.vouch(owner.sub, at);
  const theirs = kit.store.data.passkeys.filter((p) => p.owner?.sub === owner.sub);
  for (const p of theirs) Object.assign(p, { owner, ownerConfirmedAt: at });
  if (theirs.length) saveQuietly(kit.store);
}

/** The last change of each store: the next one waits for it. */
const changes = new WeakMap<AuthStore, Promise<unknown>>();

/**
 * Applies `change`, which returns how to take it back, and saves. When the file cannot be
 * written the change is undone in memory too, so what the app shows never disagrees with what
 * survives a restart. Only this change is undone, never the whole data: a one-time code spent
 * meanwhile stays spent. One change at a time.
 */
export function commit(store: AuthStore, change: (data: AuthData) => () => void): Promise<void> {
  const next = (changes.get(store) ?? Promise.resolve()).then(async () => {
    const undo = change(store.data);
    try {
      await store.save();
    } catch (e) {
      undo();
      throw e;
    }
  });
  changes.set(store, next.catch(() => {}));
  return next;
}

/**
 * Checks a passkey assertion against the stored key, the user verified by the authenticator.
 * Null when it does not pass; `use` names the attempt in the server log.
 */
export async function checkAssertion(passkey: StoredPasskey, response: AuthenticationResponseJSON, challenge: string, rp: RelyingParty, use: "sign-in" | "unlock") {
  // Some 300 files for the few requests about passkeys: not at the start of the server.
  const { verifyAuthenticationResponse } = await import("@simplewebauthn/server");
  try {
    const verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: { id: passkey.id, publicKey: Buffer.from(passkey.publicKey, "base64url"), counter: passkey.counter, transports: passkey.transports },
      requireUserVerification: true,
    });
    return verified.verified ? verified.authenticationInfo : null;
  } catch (e) {
    console.warn(`passkey ${use} refused: ${logSafe((e as Error).message)}`);
    return null;
  }
}

export type SecondFactor = "totp" | "recovery" | null;

/**
 * Checks a TOTP code or a recovery code. A match is spent in memory at once, so the same code
 * cannot pass twice, even in concurrent requests. A recovery code counts only once the file says
 * it is spent, else it would work again after a restart: throws when that cannot be written.
 */
export async function checkSecondFactor(store: AuthStore, code: string): Promise<SecondFactor> {
  const totp = store.data.totp;
  if (!totp) return null;
  if (looksLikeTotp(code)) {
    const step = verifyTotp(totp.secret, code, totp.lastCounter);
    if (step === null) return null;
    totp.lastCounter = step;
    saveQuietly(store);
    return "totp";
  }
  const salt = store.data.recovery?.salt;
  if (!salt) return null;
  const hash = await hashRecoveryCode(code, salt);
  // Looked up again whenever something was awaited: another request may have spent a code meanwhile.
  const find = () => (store.data.recovery?.salt === salt ? matchHash(hash, store.data.recovery.hashes) : -1);
  if (find() < 0) return null;
  let spent = false;
  await commit(store, (data) => {
    const i = find();
    const hashes = data.recovery?.hashes;
    if (i < 0 || !hashes) return () => {};
    const [code] = hashes.splice(i, 1);
    spent = true;
    return () => void hashes.splice(i, 0, code!);
  });
  return spent ? "recovery" : null;
}

export type PasswordCheck =
  | { ok: true; method: "password" | "password+2fa"; recoveryCodesLeft?: number }
  /** The password was right; a TOTP or recovery code is needed too (no failure counted). */
  | { ok: false; need: "totp" }
  | { ok: false; status: number; message: string; retryAfter?: number };

/**
 * The password sign-in rules, shared by sign-in and unlock: the limiters, OIDC_ONLY,
 * AUTH_REQUIRE_2FA and the second factor. `wrong` is the status for a wrong password or code
 * (401 at sign-in; 403 to a signed-in session, where a 401 would mean "signed out").
 */
export async function checkPassword(kit: AuthKit, ip: string, body: { password?: unknown; code?: unknown } | null, wrong: 401 | 403): Promise<PasswordCheck> {
  const { config, limiter, store } = kit;
  // From here to `limiter.fail` nothing awaits, so a burst of concurrent guesses cannot all
  // slip past the check before the first failure is counted.
  const wait = limiter.retryAfter(ip);
  if (wait > 0) return { ok: false, status: 429, message: "Too many failed attempts, try again later", retryAfter: wait };
  if (config.oidcOnly) return { ok: false, status: 403, message: "Password sign-in is turned off on this server (OIDC_ONLY)" };
  const password = body?.password;
  if (typeof password !== "string" || !safeEqual(password, config.appPassword)) {
    limiter.fail(ip);
    return { ok: false, status: wrong, message: "Wrong password" };
  }
  const policy = passwordLoginPolicy(store.data, config.require2fa);
  if (policy === "refused")
    return { ok: false, status: 403, message: "Password sign-in is turned off on this server (AUTH_REQUIRE_2FA): sign in with a passkey" };
  if (policy === "password") return { ok: true, method: "password" };
  const code = body?.code;
  if (code === undefined || code === null || code === "") return { ok: false, need: "totp" };
  const second = await checkCode(kit, ip, code, wrong);
  if (!second.ok) return second;
  return { ok: true, method: "password+2fa", ...(second.factor === "recovery" ? { recoveryCodesLeft: store.data.recovery?.hashes.length ?? 0 } : {}) };
}

export type CodeCheck = { ok: true; factor: "totp" | "recovery" } | { ok: false; status: number; message: string; retryAfter?: number };

/**
 * A code sent with the right password, under the limiters. The caller has just asked
 * `limiter.retryAfter` with no await since: the failure is counted before anything is awaited.
 */
export async function checkCode(kit: AuthKit, ip: string, code: unknown, wrong: 401 | 403): Promise<CodeCheck> {
  const { limiter, store } = kit;
  if (typeof code !== "string" || code.length > 64) {
    limiter.fail(ip);
    return { ok: false, status: wrong, message: "Wrong code" };
  }
  const isTotp = looksLikeTotp(code);
  if (isTotp) {
    const all = kit.totpLimiter.retryAfter(ALL);
    if (all > 0) return { ok: false, status: 429, message: "Too many wrong codes. Use a recovery code or a passkey, or try again later.", retryAfter: all };
  }
  // A recovery code check awaits a hash: count the failure first, forgive it on success.
  const counted = limiter.fail(ip);
  const countedAll = isTotp ? kit.totpLimiter.fail(ALL) : null;
  let factor: SecondFactor;
  try {
    factor = await checkSecondFactor(store, code);
  } catch (e) {
    console.warn(`Cannot write ${store.file}: ${(e as Error).message}`);
    limiter.forgive(ip, counted);
    return { ok: false, status: 500, message: "The server cannot save that this recovery code is used, so it was not accepted. Check that DATA_DIR can be written to." };
  }
  if (!factor) return { ok: false, status: wrong, message: "Wrong code" };
  limiter.forgive(ip, counted);
  if (countedAll !== null) kit.totpLimiter.forgive(ALL, countedAll);
  return { ok: true, factor };
}
