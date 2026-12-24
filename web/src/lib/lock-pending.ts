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
