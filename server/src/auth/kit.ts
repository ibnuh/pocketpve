/**
 * What the sign-in and security routes share: the credential store, the WebAuthn challenges,
 * the one failure limiter (password, TOTP, recovery codes, passkeys and re-entered passwords
 * all count against it), and the second-factor check.
 */
import type { Config } from "../config.ts";
import type { Ctx } from "../http.ts";
import { clientIp } from "../http.ts";
import { LoginLimiter, safeEqual } from "../session.ts";
import { AppLock } from "./applock.ts";
import { ChallengeStore } from "./challenges.ts";
import { OidcClient } from "./oidc.ts";
import type { AuthData, AuthStore } from "./store.ts";
import { passwordLoginPolicy } from "./policy.ts";
import { hashRecoveryCode, looksLikeTotp, matchHash, verifyTotp } from "./totp.ts";

/** Passkey sign-in options one client address may ask for per minute. */
export const PASSKEY_OPTIONS_PER_MINUTE = 30;

export interface AuthKit {
  config: Config;
  store: AuthStore;
  challenges: ChallengeStore;
  limiter: LoginLimiter;
  /**
   * Requests for passkey sign-in options, per client address. That endpoint is open to anyone
   * and each answer holds a challenge in memory: far more than a person needs, far fewer than
   * a flood. Kept apart from `limiter`, so asking for options never blocks a sign-in.
   */
  optionsLimiter: LoginLimiter;
  /** The app lock of every session (in memory). */
  lock: AppLock;
  /** OpenID Connect, when OIDC_ISSUER is set. */
  oidc: OidcClient | null;
}

export function createAuthKit(config: Config, store: AuthStore, lock = new AppLock()): AuthKit {
  return {
    config,
    store,
    challenges: new ChallengeStore(),
    limiter: new LoginLimiter(),
    optionsLimiter: new LoginLimiter(PASSKEY_OPTIONS_PER_MINUTE, 60_000),
    lock,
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
 * Applies `change` and saves. When the file cannot be written the change is undone in memory
 * too, so what the app shows never disagrees with what survives a restart.
 */
export async function commit(store: AuthStore, change: (data: AuthData) => void): Promise<void> {
  const before = structuredClone(store.data);
  change(store.data);
  try {
    await store.save();
  } catch (e) {
    store.data = before;
    throw e;
  }
}

export type SecondFactor = "totp" | "recovery" | null;

/**
 * Checks a TOTP code or a recovery code. A match is spent in memory at once (before any save),
 * so the same code cannot pass twice, even in concurrent requests.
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
  // Read the list again after the await: another request may have spent a code meanwhile.
  const recovery = store.data.recovery;
  const i = recovery && recovery.salt === salt ? matchHash(hash, recovery.hashes) : -1;
  if (i < 0 || !recovery) return null;
  recovery.hashes.splice(i, 1);
  saveQuietly(store);
  return "recovery";
}

export type PasswordCheck =
  | { ok: true; method: "password" | "password+2fa"; recoveryCodesLeft?: number }
  /** The password was right; a TOTP or recovery code is needed too (no failure counted). */
  | { ok: false; need: "totp" }
  | { ok: false; status: number; message: string; retryAfter?: number };

/**
 * The password sign-in rules, shared by sign-in and unlock: the limiter, OIDC_ONLY,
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
  if (typeof code !== "string" || code.length > 64) {
    limiter.fail(ip);
    return { ok: false, status: wrong, message: "Wrong code" };
  }
  // A recovery code check awaits a hash: count the failure first, forgive it on success.
  const counted = limiter.fail(ip);
  const factor = await checkSecondFactor(store, code);
  if (!factor) return { ok: false, status: wrong, message: "Wrong code" };
  limiter.forgive(ip, counted);
  return { ok: true, method: "password+2fa", ...(factor === "recovery" ? { recoveryCodesLeft: store.data.recovery?.hashes.length ?? 0 } : {}) };
}
