/**
 * "Lock now" has to reach the server, which is the one that enforces the lock. When it cannot
 * be reached, the wish is kept (also across a reload) and is the first thing sent once it can:
 * asking for the session before that would answer "unlocked" and take the lock screen away.
 */
import { ApiError, app } from "./api.ts";

const KEY = "pocketpve.lockPending";
const TIMEOUT_MS = 8000;
let pending = false;

export function lockPending(): boolean {
  try {
    return pending || localStorage.getItem(KEY) !== null;
  } catch {
    return pending;
  }
}

function setPending(on: boolean): void {
  pending = on;
  try {
    if (on) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode: kept until the page goes */
  }
}

/** Locks this session on the server. Throws while the server does not answer. */
export async function sendLock(): Promise<void> {
  setPending(true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      app.post("lock/lock", undefined, { noAuthRedirect: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ApiError(0, "The PocketPVE server did not answer in time")), TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    // Any answer of its own settles it: 401 (signed out) or 409 (no lock on this device).
    if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500) throw e;
  } finally {
    clearTimeout(timer);
  }
  setPending(false);
}

/** Sends a lock the server has not heard of yet; before every look at the session. */
export const settleLock = (): Promise<void> => (lockPending() ? sendLock() : Promise.resolve());

// The last touch or key, kept so that a reload (or a phone that threw the hidden app away)
// does not start the idle time over. Removed on every lock and sign-out: an unlock or a new
// sign-in, also one that comes back by a page load, starts from then.
const TOUCH_KEY = "pocketpve.lastTouch";

/** Null when there is none, or it is nonsense or in the future. */
export function lastTouch(): number | null {
  try {
    const at = Number(localStorage.getItem(TOUCH_KEY));
    return at > 0 && at <= Date.now() ? at : null;
  } catch {
    return null;
  }
}

/** Only ever moves forward (another tab may be ahead). Without `create` nothing is written
 *  where there is none: another tab has locked, and an older time must not come back. */
export function saveTouch(at: number, create = false): void {
  try {
    if (!create && localStorage.getItem(TOUCH_KEY) === null) return;
    if ((lastTouch() ?? 0) < at) localStorage.setItem(TOUCH_KEY, String(at));
  } catch {
    /* private mode: a reload starts the idle time over */
  }
}

export function forgetTouch(): void {
  try {
    localStorage.removeItem(TOUCH_KEY);
  } catch {
    /* nothing was kept */
  }
}
