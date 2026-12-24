/**
 * The app lock: a device that turned it on (Settings > Security) is locked after N minutes
 * in the background or idle, and must verify again (passkey, password, OIDC) to go on.
 *
 * The server enforces it; the client lock screen is only the face of it.
 * - The timeout is signed into the session cookie (`lock`), so the server knows a device has
 *   it on without the client sending anything, and a restart cannot forget it.
 * - Per session id (`sid`) the server keeps, in memory, when the session was last active
 *   (`seen`: any API call or console input while unlocked) and when it last verified a factor
 *   (`verified`). A request that comes more than N minutes after `seen` locks the session; a
 *   locked session gets 423 on every API call and console upgrade until it unlocks. A refused
 *   request never moves `seen`, and `locked` is sticky until a factor is verified.
 * - No entry for a session that has the lock on (after a restart, or evicted) means locked:
 *   it fails closed.
 *
 * The app polls every few seconds while it is visible and stops while it is hidden, so the
 * server's gap catches a phone that was put away. Idle while visible (polling goes on) is the
 * client's part: it watches for input and calls "lock now" (POST /api/lock/lock).
 */
import type { Session } from "../session.ts";

/** How recently a factor must have been verified to turn the lock off or make it longer. */
export const REVERIFY_MS = 5 * 60_000;

interface Entry {
  /** Last activity while unlocked (epoch ms). */
  seen: number;
  /** Last sign-in or unlock with a factor (epoch ms); 0 when unknown. */
  verified: number;
  locked: boolean;
  /** The timeout last chosen for this session (0: off), when that was since the server started. */
  minutes?: number;
}

export interface LockState {
  /** Minutes, or null when this device has no app lock. */
  minutes: number | null;
  locked: boolean;
  /** When it locks unless there is activity first (epoch ms); null when off or locked. */
  unlockedUntil: number | null;
  /** How long ago a factor was verified (ms), while the lock is on and open; absent when unknown. */
  verifiedAgo?: number;
}

export class AppLock {
  private entries = new Map<string, Entry>();
  private listeners = new Set<(sid: string) => void>();
  private max: number;

  constructor(max = 10_000) {
    this.max = max;
  }

  /** The lock state of a session, locking it when its time is up. Does not count as activity. */
  state(session: Session, now = Date.now()): LockState {
    const minutes = (this.chosen(session.sid) ?? session.lock) || null;
    if (!minutes) return { minutes: null, locked: false, unlockedUntil: null };
    // A lock needs a sid to be tracked; a cookie with a lock always has one (signClaims).
    const entry = session.sid ? this.entries.get(session.sid) : undefined;
    if (!entry || entry.locked) return { minutes, locked: true, unlockedUntil: null };
    const until = entry.seen + minutes * 60_000;
    if (now >= until) {
      this.lock(session.sid!);
      return { minutes, locked: true, unlockedUntil: null };
    }
    return { minutes, locked: false, unlockedUntil: until, ...(entry.verified ? { verifiedAgo: Math.max(0, now - entry.verified) } : {}) };
  }

  /** Activity of an unlocked session: moves the timer on. Call only after `state` said unlocked. */
  touch(session: Session, now = Date.now()): void {
    if (!session.sid) return;
    const entry = this.entries.get(session.sid);
    if (entry && !entry.locked) entry.seen = now;
  }

  /** A factor was verified for this session (sign-in or unlock): unlocked, timer restarted. */
  verify(sid: string, now = Date.now()): void {
    const entry = this.entries.get(sid);
    if (entry) {
      // Re-inserted so the Map's order stays "least recently verified first".
      this.entries.delete(sid);
      Object.assign(entry, { seen: now, verified: now, locked: false });
      this.entries.set(sid, entry);
      return;
    }
    // When full, the oldest entries go; their sessions then count as locked (fail closed).
    while (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(sid, { seen: now, verified: now, locked: false });
  }

  /** The lock was just turned on, changed or (0) turned off for this session: its timer starts now. */
  start(sid: string, minutes: number, now = Date.now()): void {
    const entry = this.entries.get(sid);
    if (entry) {
      // An unlocked session starts its new timeout now (not from a stale last activity).
      if (!entry.locked) entry.seen = now;
      entry.minutes = minutes;
      return;
    }
    while (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(sid, { seen: now, verified: 0, locked: false, minutes });
  }

  /**
   * The timeout last chosen for this session (0: off), or undefined when that was before the
   * server started. It wins over the cookie: an answer that was under way while the setting
   * changed can put the older cookie back.
   */
  chosen(sid: string | undefined): number | undefined {
    return sid ? this.entries.get(sid)?.minutes : undefined;
  }

  /** Locks the session now ("Lock now", or its time ran out) and tells the listeners. */
  lock(sid: string): void {
    const entry = this.entries.get(sid);
    if (entry) entry.locked = true;
    for (const fn of this.listeners) {
      try {
        fn(sid);
      } catch {
        /* a listener never stops the lock */
      }
    }
  }

  /** Whether a factor was verified for this session in the last `REVERIFY_MS`. */
  recentlyVerified(sid: string | undefined, now = Date.now()): boolean {
    const entry = sid ? this.entries.get(sid) : undefined;
    return !!entry && !entry.locked && now - entry.verified < REVERIFY_MS;
  }

  /**
   * Forgets when every other session last verified: the sign-in rules got stricter, so a
   * check made before (the password alone) no longer counts as a full one.
   */
  expireVerified(except: string | undefined): void {
    for (const [sid, entry] of this.entries) if (sid !== except) entry.verified = 0;
  }

  /** Called with the sid of every session that locks (the consoles close theirs). */
  onLock(fn: (sid: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get size(): number {
    return this.entries.size;
  }
}
