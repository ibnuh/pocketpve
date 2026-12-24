import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "pp_session";
export const SESSION_TTL_S = 30 * 24 * 3600;
/**
 * How long the OpenID Connect provider's word about a user counts, for their sessions and their
 * passkeys: someone removed at the provider only is out at the latest this long after.
 */
export const OIDC_VOUCH_TTL_S = 30 * 24 * 3600;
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

/** What the access rules need to know about an OpenID Connect user. */
export interface OidcIdentity {
  sub: string;
  /** Only an address the provider marked as verified. */
  email?: string;
  /** The groups of OIDC_ALLOWED_GROUPS the user was in. */
  groups: string[];
}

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
  /** The OIDC user behind this session: set by an OIDC sign-in, and by a sign-in with a passkey
   *  that user added. A passkey added from this session remembers it. */
  owner?: OidcIdentity;
  /** When the provider last vouched for that user (epoch s): the OIDC sign-in, or for a passkey
   *  sign-in what the passkey keeps. Renewing the cookie does not move it. */
  ownerAt?: number;
}

/** What a session carries besides its times: everything `signSession` writes. */
export type SessionClaims = Pick<Session, "method" | "sid" | "sub" | "email" | "lock" | "owner" | "ownerAt">;

/** The claims of a session, to sign it again (cookie renewal, a changed app lock). */
export const claimsOf = (s: Session): SessionClaims => ({
  method: s.method,
  ...(s.sid ? { sid: s.sid } : {}),
  ...(s.sub ? { sub: s.sub } : {}),
  ...(s.email ? { email: s.email } : {}),
  ...(s.lock ? { lock: s.lock } : {}),
  ...(s.owner ? { owner: s.owner } : {}),
  ...(s.ownerAt !== undefined ? { ownerAt: s.ownerAt } : {}),
});

/** A fresh session id: 9 random bytes, 12 base64url characters. */
export const newSid = (): string => randomBytes(9).toString("base64url");

const nowS = () => Math.floor(Date.now() / 1000);

function mac(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

/** Caps an OIDC subject, e-mail or group before it goes into a cookie. */
const capClaim = (v: string | undefined, max = 200) => (v ? v.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max) : undefined);
/** A subject may be 255 characters and is compared with the rules as a whole. */
const SUB_MAX = 255;
/** One matching group is enough to be let in; a few are kept so a cookie stays small. */
const OWNER_GROUPS_MAX = 5;

/** An identity as read back from a cookie or auth.json; null when it is not one. */
export function parseIdentity(v: unknown): OidcIdentity | null {
  if (typeof v !== "object" || v === null) return null;
  const { sub, email, groups } = v as Record<string, unknown>;
  if (typeof sub !== "string" || !sub || !Array.isArray(groups) || !groups.every((g) => typeof g === "string")) return null;
  if (email !== undefined && typeof email !== "string") return null;
  return { sub, ...(email ? { email } : {}), groups: [...(groups as string[])] };
}

function capIdentity(o: OidcIdentity): OidcIdentity {
  const email = capClaim(o.email);
  return { sub: capClaim(o.sub, SUB_MAX) ?? "", ...(email ? { email } : {}), groups: o.groups.slice(0, OWNER_GROUPS_MAX).map((g) => capClaim(g) ?? "") };
}

export function signSession(
  secret: string,
  now = nowS(),
  method: AuthMethod = "password",
  sid: string = newSid(),
  extra: Pick<Session, "sub" | "email" | "lock" | "owner" | "ownerAt"> = {},
  /** The cookie expires no later than this (epoch s). */
  until = Infinity,
): string {
  const sub = capClaim(extra.sub, SUB_MAX);
  const email = capClaim(extra.email);
  const lock = extra.lock && LOCK_MINUTES.includes(extra.lock) ? extra.lock : undefined;
  const body = { iat: now, exp: Math.min(now + SESSION_TTL_S, until), m: method, sid, ...(sub ? { sub } : {}), ...(email ? { em: email } : {}), ...(lock ? { lk: lock } : {}), ...(extra.owner ? { own: capIdentity(extra.owner) } : {}), ...(extra.ownerAt !== undefined ? { oat: extra.ownerAt } : {}) };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${mac(secret, payload).toString("base64url")}`;
}

/** `signSession` from a set of claims (keeps the sid; a session without one gets a new one). */
export const signClaims = (secret: string, claims: SessionClaims, now = nowS(), until = Infinity): string =>
  signSession(secret, now, claims.method, claims.sid ?? newSid(), { sub: claims.sub, email: claims.email, lock: claims.lock, owner: claims.owner, ownerAt: claims.ownerAt }, until);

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
      own?: unknown;
      oat?: unknown;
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
    const owner = parseIdentity(s.own);
    if (owner) session.owner = owner;
    if (typeof s.oat === "number") session.ownerAt = s.oat;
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

/** Every value sent under this name: a sibling subdomain can put one of its own in front. */
export function readCookies(header: string | undefined, name: string): string[] {
  return (header ?? "")
    .split(";")
    .map((part) => [part.indexOf("="), part] as const)
    .filter(([eq, part]) => eq > 0 && part.slice(0, eq).trim() === name)
    .map(([eq, part]) => part.slice(eq + 1).trim());
}

export function sessionCookie(value: string, secure: boolean, maxAge = SESSION_TTL_S): string {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

// ---- App lock cookie (pp_lock) -------------------------------------------------------------

/**
 * Kept by a device while its app lock is on, next to the session cookie and after signing out,
 * so that neither signing out nor a sign-in started from another site (the browser then leaves
 * the SameSite=Strict session cookie out) is a way around the lock: the next sign-in on this
 * browser keeps it, and an OIDC sign-in asks the provider for a fresh login (its SSO session
 * alone would otherwise let anyone back in). Lax and on /api/auth, so it comes along on a
 * navigation from another site and on the provider's redirect back.
 */
export const LOCK_COOKIE = "pp_lock";
export const LOCK_COOKIE_TTL_S = 30 * 24 * 3600;
export const LOCK_COOKIE_PATH = "/api/auth";

export interface LockCookie {
  /** The app lock of the device (minutes). */
  lock: number;
  /** The next sign-in must be a fresh one. */
  forcedFresh: true;
}

/** A key of its own, so this cookie can never pass as a session or OIDC cookie (or back). */
const lockKey = (secret: string) => createHmac("sha256", secret).update("pocketpve-lock-cookie").digest();

export function signLockCookie(secret: string, lock: number, now = nowS()): string {
  const payload = Buffer.from(JSON.stringify({ k: "lock", lk: lock, iat: now })).toString("base64url");
  return `${payload}.${createHmac("sha256", lockKey(secret)).update(payload).digest("base64url")}`;
}

export function verifyLockCookie(secret: string, token: string | undefined, now = nowS()): LockCookie | null {
  if (!token || token.length > 1024) return null;
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, "base64url");
  if (given.toString("base64url") !== sig) return null; // one spelling only
  const expected = createHmac("sha256", lockKey(secret)).update(payload).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const t = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { k?: unknown; lk?: unknown; iat?: unknown };
    if (t.k !== "lock" || typeof t.iat !== "number" || t.iat > now + 60 || now - t.iat > LOCK_COOKIE_TTL_S) return null;
    if (typeof t.lk !== "number" || !LOCK_MINUTES.includes(t.lk)) return null;
    return { lock: t.lk, forcedFresh: true };
  } catch {
    return null;
  }
}

export function lockCookie(value: string, secure: boolean, maxAge = LOCK_COOKIE_TTL_S): string {
  return `${LOCK_COOKIE}=${value}; Path=${LOCK_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

/**
 * The rate-limit key for a client address. IPv6 clients usually own a whole /64, so they are
 * counted per /64; anything else is used as is.
 */
export function limiterKey(ip: string): string {
  // IPv4-mapped (::ffff:a.b.c.d): keyed as the IPv4 address. Only the dotted spelling is
  // stripped by text; any other spelling is parsed as IPv6 below, so "::ffff:0:0:0:0:0:0"
  // and "0:ffff::" (one address) cannot end up with different keys.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  const a = mapped ? mapped[1]! : ip;
  if (!a.includes(":")) return a;
  const [head = "", tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** The bucket that clients share once the limiter's table is full. */
const OVERFLOW = "\0overflow";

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
    return this.failures.size < this.maxKeys ? key : OVERFLOW;
  }

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /**
   * Seconds until the client may try again, or 0 when it is not blocked. Failures counted in
   * the shared overflow bucket (table full) still count once the client has an entry again:
   * a client whose own failures all came after the overflow's oldest one is held to both
   * together. A client whose entry predates the flood is held to its own failures only.
   */
  retryAfter(ip: string, now = Date.now()): number {
    const key = this.key(ip, now);
    let list = this.recent(key, now);
    if (key !== OVERFLOW && this.failures.has(OVERFLOW)) {
      const shared = this.recent(OVERFLOW, now);
      if (shared.length && (list.length === 0 || list[0]! > shared[0]!)) list = [...shared, ...list].sort((a, b) => a - b);
    }
    if (list.length < this.max) return 0;
    // Blocked until enough of the oldest failures leave the window to fall below `max`.
    return Math.max(1, Math.ceil((list[list.length - this.max]! + this.windowMs - now) / 1000));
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
    for (const list of [this.failures.get(limiterKey(ip)), this.failures.get(OVERFLOW)]) {
      const i = list?.indexOf(at) ?? -1;
      if (list && i >= 0) return void list.splice(i, 1);
    }
  }

  get size(): number {
    return this.failures.size;
  }
}
