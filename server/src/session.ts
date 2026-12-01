import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "pp_session";
export const SESSION_TTL_S = 30 * 24 * 3600;
/** A session older than this gets a fresh cookie, which is what makes the 30 days rolling. */
export const RENEW_AFTER_S = 24 * 3600;

/**
 * How the session was signed in: `password` alone, `password+2fa` (a TOTP or recovery code
 * too), `passkey` or `oidc` (an OpenID Connect provider). Cookies from before this field
 * existed carry none and count as `password`.
 */
export type AuthMethod = "password" | "password+2fa" | "passkey" | "oidc";
const METHODS: readonly AuthMethod[] = ["password", "password+2fa", "passkey", "oidc"];

/** App lock timeouts a device can pick, in minutes. */
export const LOCK_MINUTES: readonly number[] = [1, 5, 15, 60];

export interface Session {
  iat: number;
  exp: number;
  method: AuthMethod;
  /** Random id given at sign-in and kept when the cookie rolls over; names the device in the
   *  activity log and keys the app lock. Cookies from before it existed have none. */
  sid?: string;
  /** OIDC sign-in: the provider's subject and, when it gave one, the e-mail address. */
  sub?: string;
  email?: string;
  /** App lock of this device: minutes in the background or idle before it locks. Carried in
   *  the signed cookie, so a restart of the server cannot forget it (it fails closed). */
  lock?: number;
}

/** What a session carries besides its times: everything `signSession` writes. */
export type SessionClaims = Pick<Session, "method" | "sid" | "sub" | "email" | "lock">;

/** The claims of a session, to sign it again (cookie renewal, a changed app lock). */
export const claimsOf = (s: Session): SessionClaims => ({
  method: s.method,
  ...(s.sid ? { sid: s.sid } : {}),
  ...(s.sub ? { sub: s.sub } : {}),
  ...(s.email ? { email: s.email } : {}),
  ...(s.lock ? { lock: s.lock } : {}),
});

/** A fresh session id: 9 random bytes, 12 base64url characters. */
export const newSid = (): string => randomBytes(9).toString("base64url");

const nowS = () => Math.floor(Date.now() / 1000);

function mac(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

/** Caps an OIDC subject or e-mail before it goes into a cookie. */
const capClaim = (v: string | undefined) => (v ? v.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) : undefined);

export function signSession(
  secret: string,
  now = nowS(),
  method: AuthMethod = "password",
  sid: string = newSid(),
  extra: Pick<Session, "sub" | "email" | "lock"> = {},
): string {
  const sub = capClaim(extra.sub);
  const email = capClaim(extra.email);
  const lock = extra.lock && LOCK_MINUTES.includes(extra.lock) ? extra.lock : undefined;
  const body = { iat: now, exp: now + SESSION_TTL_S, m: method, sid, ...(sub ? { sub } : {}), ...(email ? { em: email } : {}), ...(lock ? { lk: lock } : {}) };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${mac(secret, payload).toString("base64url")}`;
}

/** `signSession` from a set of claims (keeps the sid; a session without one gets a new one). */
export const signClaims = (secret: string, claims: SessionClaims, now = nowS()): string =>
  signSession(secret, now, claims.method, claims.sid ?? newSid(), { sub: claims.sub, email: claims.email, lock: claims.lock });

export function verifySession(secret: string, token: string | undefined, now = nowS()): Session | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const given = Buffer.from(sig, "base64url");
  // Decoding skips characters outside the alphabet and the unused low bits of the last one:
  // only the one spelling the server issued is accepted.
  if (given.toString("base64url") !== sig) return null;
  const expected = mac(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      iat?: unknown;
      exp?: unknown;
      m?: unknown;
      sid?: unknown;
      sub?: unknown;
      em?: unknown;
      lk?: unknown;
    };
    if (typeof s.iat !== "number" || typeof s.exp !== "number") return null;
    // A small allowance for clock steps; anything further in the future is not ours.
    if (s.exp <= now || s.iat > now + 60) return null;
    if (s.m !== undefined && !METHODS.includes(s.m as AuthMethod)) return null;
    const session: Session = { iat: s.iat, exp: s.exp, method: (s.m as AuthMethod | undefined) ?? "password" };
    if (typeof s.sid === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(s.sid)) session.sid = s.sid;
    if (typeof s.sub === "string" && s.sub) session.sub = s.sub;
    if (typeof s.em === "string" && s.em) session.email = s.em;
    if (typeof s.lk === "number" && LOCK_MINUTES.includes(s.lk)) session.lock = s.lk;
    return session;
  } catch {
    return null;
  }
}

const compareKey = randomBytes(32);

/** Constant-time string compare; hashing first hides the length difference too. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHmac("sha256", compareKey).update(a).digest();
  const hb = createHmac("sha256", compareKey).update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function sessionCookie(value: string, secure: boolean, maxAge = SESSION_TTL_S): string {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

/**
 * The rate-limit key for a client address. IPv6 clients usually own a whole /64, so they are
 * counted per /64; anything else is used as is.
 */
export function limiterKey(ip: string): string {
  const a = ip.replace(/^::ffff:/i, "");
  if (!a.includes(":")) return a;
  const [head = "", tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Sliding-window failure counter keyed by client address. */
export class LoginLimiter {
  private failures = new Map<string, number[]>();
  private max: number;
  private windowMs: number;
  private maxKeys: number;

  constructor(max = 5, windowMs = 5 * 60_000, maxKeys = 10_000) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  /**
   * Once the table is full (after dropping expired entries), unknown clients share one
   * bucket: a flood of fresh addresses cannot grow memory or earn anyone extra tries.
   */
  private key(raw: string, now: number): string {
    const key = limiterKey(raw);
    if (this.failures.has(key) || this.failures.size < this.maxKeys) return key;
    for (const k of this.failures.keys()) this.recent(k, now);
    return this.failures.size < this.maxKeys ? key : "\0overflow";
  }

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Seconds until the client may try again, or 0 when it is not blocked. */
  retryAfter(ip: string, now = Date.now()): number {
    const list = this.recent(this.key(ip, now), now);
    if (list.length < this.max) return 0;
    return Math.max(1, Math.ceil((list[0]! + this.windowMs - now) / 1000));
  }

  /** Counts a failure; returns its time, which `forgive` takes to take it back. */
  fail(ip: string, now = Date.now()): number {
    const key = this.key(ip, now);
    this.failures.set(key, [...this.recent(key, now), now].slice(-this.max));
    return now;
  }

  /**
   * Takes back one failure counted by `fail`. A check that has to await (a passkey signature,
   * a recovery code hash) counts a failure before it starts, so a burst of concurrent guesses
   * cannot all pass `retryAfter`, and forgives it when the check succeeds.
   */
  forgive(ip: string, at: number): void {
    const key = limiterKey(ip);
    const list = this.failures.get(key) ?? this.failures.get("\0overflow");
    const i = list?.indexOf(at) ?? -1;
    if (list && i >= 0) list.splice(i, 1);
  }

  get size(): number {
    return this.failures.size;
  }
}
