/**
 * Which session cookies still count. The cookie itself is signed and stateless (session.ts);
 * what the server remembers, in `<DATA_DIR>/sessions.json` (mode 600, atomic writes), is what
 * was ended early: the ids that signed out, and the time of "Sign out other devices". Also
 * which sessions had the app lock on: a browser whose cookies were deleted looks like a new
 * device, and an OIDC sign-in from it must not slip past the lock (`lockInUse`).
 * Every check of a cookie and every new cookie goes through here. So does the limit on a session
 * with an OpenID Connect user behind it: it ends `OIDC_VOUCH_TTL_S` after the provider last
 * vouched for them, however much it is used.
 *
 * - A missing file means nothing was ended. A damaged one stops the server: starting without it
 *   would let signed-out cookies in again.
 * - A failed write is logged; what was ended stays ended until the server restarts.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readIfThere, writeAtomic } from "../alerts/store.ts";
import { COOKIE_NAME, OIDC_VOUCH_TTL_S, SESSION_TTL_S, readCookies, sessionCookie, signClaims, verifySession, type Session, type SessionClaims } from "../session.ts";

export const SESSIONS_FILE = "sessions.json";
/** Signed-out ids kept at most; past it the one that expires first goes. */
export const MAX_REVOKED = 5000;
/**
 * How long the session that signed the others out may still use its old cookie: requests it
 * sent before the new one arrived would otherwise send it to the sign-in screen.
 */
export const GRACE_S = 30;

/**
 * `ending`: the old cookie of a session that has a new one; it is never signed again.
 * `revouched`: the provider vouched again since the cookie was signed; sign it anew.
 */
export type LiveSession = Session & { ending?: true; revouched?: true };

const nowS = () => Math.floor(Date.now() / 1000);

/** These maps are in expiry order: what expired and what is over the cap are at the front. */
function prune(ids: Map<string, number>, now: number): void {
  for (const [sid, exp] of ids) {
    if (exp > now && ids.size <= MAX_REVOKED) break;
    ids.delete(sid);
  }
}

/** Keeps an id until no cookie of its session can be valid (a minute over: one may be issued a moment after this). */
function remember(ids: Map<string, number>, sid: string, now: number): void {
  ids.delete(sid);
  ids.set(sid, now + SESSION_TTL_S + 60);
  prune(ids, now);
}

export class Sessions {
  private readonly secret: string;
  /** Null for a store that only lives in memory (tests). */
  readonly file: string | null;
  /** Signed-out session ids, each with the time its last possible cookie expires (seconds). */
  private revoked = new Map<string, number>();
  /** Cookies issued up to this time (seconds) were signed out from another device. */
  private othersBefore = 0;
  /** Sessions with the app lock on, each with the time its last possible cookie expires. */
  private locks = new Map<string, number>();
  private spared: { sid: string; until: number } | null = null;
  /** Whether OpenID Connect is configured: only then does its user's vouching run out. */
  private readonly oidc: boolean;
  /** When the provider last vouched for each subject since the server started (epoch s). */
  private vouched = new Map<string, number>();
  private listeners = new Set<(before: number) => void>();
  private chain: Promise<void> = Promise.resolve();

  private constructor(secret: string, file: string | null, oidc: boolean) {
    this.secret = secret;
    this.file = file;
    this.oidc = oidc;
  }

  static memory(secret: string, oidc = false): Sessions {
    return new Sessions(secret, null, oidc);
  }

  /** Reads `<dir>/sessions.json`. Missing is fine; unreadable or damaged throws. Writes nothing. */
  static async open(dir: string, secret: string, oidc = false): Promise<Sessions> {
    const file = join(dir, SESSIONS_FILE);
    const sessions = new Sessions(secret, file, oidc);
    const text = await readIfThere(file);
    if (text === null) return sessions;
    const bad = () => new Error(`${file} is damaged; fix it, or delete it (signed-out sessions that have not expired then work again)`);
    let raw: { version?: unknown; othersBefore?: unknown; revoked?: unknown; locks?: unknown };
    try {
      raw = JSON.parse(text) as typeof raw;
    } catch {
      throw bad();
    }
    const isEntry = (e: unknown): e is [string, number] => Array.isArray(e) && typeof e[0] === "string" && Number.isFinite(e[1]);
    const isList = (v: unknown): v is [string, number][] => Array.isArray(v) && v.every(isEntry);
    if (raw?.version !== 1 || !Number.isFinite(raw.othersBefore) || !isList(raw.revoked) || !isList(raw.locks)) throw bad();
    sessions.othersBefore = raw.othersBefore as number;
    const byExpiry = (list: [string, number][]) => new Map([...list].sort((a, b) => a[1] - b[1]));
    sessions.revoked = byExpiry(raw.revoked);
    sessions.locks = byExpiry(raw.locks);
    prune(sessions.revoked, nowS());
    return sessions;
  }

  /** The session of a cookie value, or null when it is forged, expired or was ended. */
  verify(token: string | undefined, now = nowS()): LiveSession | null {
    const session = verifySession(this.secret, token, now);
    if (!session) return null;
    const state = this.state(session, now);
    if (state === "ended") return null;
    const live: LiveSession = state === "ending" ? { ...session, ending: true } : session;
    if (!this.oidc || !live.owner) return live;
    // Every sign-in with an owner writes the time: a cookie without it is refused.
    if (live.ownerAt === undefined) return null;
    const had = live.ownerAt;
    const seen = this.vouched.get(live.owner.sub) ?? 0;
    // A time from the future is from a clock that was set back since.
    const at = seen > had && seen <= now + 60 ? seen : had;
    if (at + OIDC_VOUCH_TTL_S <= now) return null;
    live.ownerAt = at;
    if (at > had) live.revouched = true;
    return live;
  }

  /** The provider just vouched for this subject (an OIDC sign-in or unlock). */
  vouch(sub: string, at: number): void {
    this.vouched.set(sub, at);
  }

  /**
   * The first valid session among the cookies of this name: a sibling subdomain can put one of
   * its own in front, which must not lock the owner out.
   */
  fromCookies(header: string | undefined, now = nowS()): LiveSession | null {
    for (const value of readCookies(header, COOKIE_NAME)) {
      const session = this.verify(value, now);
      if (session) return session;
    }
    return null;
  }

  /** Whether a session verified earlier may still be signed again (asked after an await). */
  current(session: Session, now = nowS()): boolean {
    return this.state(session, now) === "valid";
  }

  /** A new cookie value, always issued after the last "Sign out other devices". */
  sign(claims: SessionClaims, now = nowS()): string {
    return signClaims(this.secret, claims, this.stamp(now), this.until(claims));
  }

  /** `sign` as a Set-Cookie value; the browser keeps it no longer than it is valid. */
  cookie(claims: SessionClaims, secure: boolean, now = nowS()): string {
    const maxAge = Math.max(0, Math.min(SESSION_TTL_S, this.until(claims) - now));
    return sessionCookie(this.sign(claims, now), secure, maxAge);
  }

  private until({ owner, ownerAt }: SessionClaims): number {
    return this.oidc && owner && ownerAt !== undefined ? ownerAt + OIDC_VOUCH_TTL_S : Infinity;
  }

  /** The time to note for something that happens now: after the last "Sign out other devices". */
  stamp(now = nowS()): number {
    // The times are whole seconds: one signed in that same second must not fall under it.
    return Math.max(now, this.cutoff(now) + 1);
  }

  /** When "Sign out other devices" was last used (epoch s); 0 when never. */
  othersSignedOutAt(now = nowS()): number {
    return this.cutoff(now);
  }

  /** Signs this session out for good. In effect at once; the promise is the save. */
  revoke(sid: string, now = nowS()): Promise<void> {
    remember(this.revoked, sid, now);
    return this.save();
  }

  /** Notes whether this session has the app lock on; saved when that is news, at most daily. */
  noteLock(sid: string, on: boolean, now = nowS()): void {
    const known = this.locks.get(sid);
    if (on ? known !== undefined && known - now > SESSION_TTL_S - 86_400 : known === undefined) return;
    if (on) remember(this.locks, sid, now);
    else this.locks.delete(sid);
    void this.save();
  }

  /** Whether any session of the last 30 days has the app lock on, signed out or not. */
  lockInUse(now = nowS()): boolean {
    prune(this.locks, now);
    return this.locks.size > 0;
  }

  /**
   * Ends every session issued up to now. The caller keeps `sid` and gives it a new cookie.
   * In effect at once; the promise is the save.
   */
  endOthers(sid: string, now = nowS()): Promise<void> {
    // A session signed in earlier in this same second may be stamped after `now` (see `stamp`).
    const before = this.stamp(now);
    this.othersBefore = before;
    this.spared = { sid, until: now + GRACE_S };
    for (const fn of this.listeners) {
      try {
        fn(before);
      } catch {
        /* a listener never stops the sign-out */
      }
    }
    return this.save();
  }

  /** Called with the cut-off time after `endOthers` (the consoles close theirs). */
  onEndOthers(fn: (before: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get size(): number {
    return this.revoked.size;
  }

  private cutoff(now: number): number {
    // A clock that was set back must not refuse every sign-in until it catches up.
    if (this.othersBefore > now + 60) this.othersBefore = now;
    return this.othersBefore;
  }

  private state(session: Session, now: number): "valid" | "ending" | "ended" {
    const { sid, iat } = session;
    if (sid && (this.revoked.get(sid) ?? 0) > now) return "ended";
    if (iat > this.cutoff(now)) return "valid";
    return sid && this.spared?.sid === sid && now < this.spared.until ? "ending" : "ended";
  }

  /** Waits for the saves already asked for (shutdown). */
  flush(): Promise<void> {
    return this.chain;
  }

  /** Calls are serialized; each writes the newest data. Never rejects. */
  private save(): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    this.chain = this.chain
      .then(async () => {
        await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
        await writeAtomic(file, `${JSON.stringify({ version: 1, othersBefore: this.othersBefore, revoked: [...this.revoked], locks: [...this.locks] })}\n`);
      })
      .catch((e: unknown) => console.warn(`Cannot write ${file}: ${(e as Error).message}. Signed-out sessions work again after a restart.`));
    return this.chain;
  }
}
