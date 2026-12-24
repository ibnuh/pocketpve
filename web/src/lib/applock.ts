/**
 * The app lock, client side (docs/app-api.md#app-lock). The server is the one that enforces
 * it: it knows the timeout from the session cookie, tracks activity per session, and answers
 * 423 once the device is locked. This module is the face of it:
 * - idle while visible: no touch or key for N minutes locks (the polls would keep the
 *   server's timer going, so the server cannot see this kind of idle). A reload does not
 *   start the N minutes over;
 * - hidden: the screen is covered at once (so the app switcher's snapshot shows nothing).
 *   The idle time runs on, so coming back N minutes after the last touch or key locks;
 * - a 423 from any call shows the lock screen.
 * The chosen timeout is also kept in localStorage, so a new sign-in on this device turns
 * the lock back on.
 */
import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { useEffect } from "react";
import { app, setLockedHandler } from "./api.ts";
import { loadWebAuthn, passkeysSupported } from "./auth.ts";
import { forgetTouch, lastTouch, saveTouch, sendLock } from "./lock-pending.ts";
import type { LockState, LockedMe, Me } from "./pve-types.ts";
import { dropSessionData, qk, queryClient } from "./queries.ts";

export const LOCK_CHOICES = [1, 5, 15, 60] as const;
const PREF_KEY = "pocketpve.lockMinutes";

export function lockPreference(): number | null {
  try {
    const v = Number(localStorage.getItem(PREF_KEY));
    return (LOCK_CHOICES as readonly number[]).includes(v) ? v : null;
  } catch {
    return null;
  }
}

function savePreference(minutes: number): void {
  try {
    if (minutes) localStorage.setItem(PREF_KEY, String(minutes));
    else localStorage.removeItem(PREF_KEY);
  } catch {
    /* private mode: the server cookie still has it */
  }
}

/** Shows the lock screen now and drops what the app had loaded: every cached answer but
 *  `me`, and the followed tasks (their polls would only get 423 and mark them failed).
 *  `refetch: false` leaves asking `me` again to the caller (see lockNow). */
export function showLocked(opts?: { refetch?: boolean }): void {
  const prev = queryClient.getQueryData<Me>(qk.me);
  if (prev?.authenticated && !prev.locked) {
    const placeholder: LockedMe = {
      authenticated: true,
      locked: true,
      lock: { minutes: prev.lock?.minutes ?? null, locked: true, unlockedUntil: null },
      // Until /me answers with what this server offers.
      unlock: { passkey: false, password: false, oidc: null },
    };
    // A `me` already under way may still answer "unlocked". Cancelling puts back what was
    // there before it, at once, so this has to come before the write.
    void queryClient.cancelQueries({ queryKey: qk.me, exact: true });
    queryClient.setQueryData<Me>(qk.me, placeholder);
  }
  dropSessionData();
  if (opts?.refetch !== false) void queryClient.invalidateQueries({ queryKey: qk.me });
}

setLockedHandler(() => showLocked());

/** "Lock now". `me` is asked only after the server has locked: an earlier answer would
 *  still say unlocked and take the lock screen away again. A server that cannot be reached
 *  hears of it before it is asked again (lib/lock-pending.ts). */
export async function lockNow(): Promise<void> {
  showLocked({ refetch: false });
  await sendLock().catch(() => {});
  await queryClient.invalidateQueries({ queryKey: qk.me });
}

export interface UnlockResult {
  ok: boolean;
  need?: "totp";
}

const unlocked = () => {
  forgetTouch(); // the idle time starts from now
  return queryClient.invalidateQueries({ queryKey: qk.me });
};

export async function unlockWithPassword(password: string, code?: string): Promise<UnlockResult> {
  const res = await app.post<UnlockResult>("lock/unlock", code ? { password, code } : { password });
  if (res.ok) await unlocked();
  return res;
}

/** Passkey with user verification (Face ID, fingerprint, device PIN). */
export async function unlockWithPasskey(): Promise<void> {
  const [optionsJSON, { startAuthentication }] = await Promise.all([
    app.post<PublicKeyCredentialRequestOptionsJSON>("lock/passkey/options"),
    loadWebAuthn(),
  ]);
  const response = await startAuthentication({ optionsJSON });
  await app.post("lock/unlock", { response });
  await unlocked();
}

/** Verifies without being locked (before turning the lock off or making it longer). */
export const verifyWithPassword = (password: string, code?: string) => app.post<UnlockResult>("lock/unlock", code ? { password, code } : { password });
export async function verifyWithPasskey(): Promise<void> {
  const [optionsJSON, { startAuthentication }] = await Promise.all([
    app.post<PublicKeyCredentialRequestOptionsJSON>("lock/passkey/options"),
    loadWebAuthn(),
  ]);
  await app.post("lock/unlock", { response: await startAuthentication({ optionsJSON }) });
}

/** Sets this device's timeout (0 = off). Throws ApiError 403 `need: verify` for a weaker one. */
export async function setLockMinutes(minutes: number): Promise<LockState> {
  const state = await app.post<LockState>("lock/settings", { minutes });
  savePreference(minutes);
  await queryClient.invalidateQueries({ queryKey: qk.me });
  return state;
}

export const canUsePasskey = (lockedMe: LockedMe) => lockedMe.unlock.passkey && passkeysSupported();

// ---- Watcher -------------------------------------------------------------------------------

const COVER = "ppCover";
const cover = (on: boolean) => {
  if (on) document.documentElement.dataset[COVER] = "";
  else delete document.documentElement.dataset[COVER];
};

/**
 * Mounted by the shell while the app is unlocked. `minutes` null means the lock is off on
 * this device; the stored preference is then applied once (a new sign-in on this device).
 */
export function useAppLockWatcher(minutes: number | null): void {
  useEffect(() => {
    if (minutes !== null) return;
    const wanted = lockPreference();
    if (wanted) void setLockMinutes(wanted).catch(() => {});
  }, [minutes]);

  useEffect(() => {
    cover(false);
    if (!minutes) return forgetTouch(); // off: nothing to keep, and nothing old to find later
    return watchIdle(minutes);
  }, [minutes]);
}

/**
 * A touch that came too late still ends in a `click`, which can reach the screen beneath before
 * the lock screen is up. Swallows that one, also when the watcher is gone by then; the next
 * touch or key ends the wait.
 */
function swallowClick(): void {
  const ends = ["pointerdown", "pointercancel", "keydown"] as const;
  const done = () => {
    window.removeEventListener("click", swallow, { capture: true });
    for (const e of ends) window.removeEventListener(e, done, { capture: true });
  };
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    done();
  };
  window.addEventListener("click", swallow, { capture: true });
  for (const e of ends) window.addEventListener(e, done, { capture: true });
}

const SAVE_TOUCH_MS = 5_000;

/** When this session last verified a factor, by this device's clock; 0 when that is not known. */
function verifiedAt(): number {
  const state = queryClient.getQueryState<Me>(qk.me);
  const me = state?.data;
  const ago = me?.authenticated ? me.lock?.verifiedAgo : undefined;
  return state && ago !== undefined ? Math.min(state.dataUpdatedAt, Date.now()) - ago : 0;
}

/** Locks after `minutes` without a touch or key, in view or not. Returns how to stop watching. */
export function watchIdle(minutes: number): () => void {
  const limit = minutes * 60_000;
  // A check with the provider reloads the page, and may have taken longer than the limit: it
  // counts as input. Only the server says when one was made.
  let lastInput = Math.max(lastTouch() ?? Date.now(), verifiedAt());
  let savedAt = 0;
  const save = () => {
    saveTouch(lastInput);
    savedAt = Date.now();
  };
  // Another tab of this device may have been touched since.
  const idle = () => Date.now() - Math.max(lastInput, lastTouch() ?? 0);
  saveTouch(lastInput, true);
  // A touch or key after the limit locks (the device may have slept past the next check),
  // and does not reach the screen underneath.
  const input = (e: Event) => {
    if (idle() < limit) {
      lastInput = Date.now();
      if (lastInput - savedAt >= SAVE_TOUCH_MS) save();
      return;
    }
    e.stopPropagation();
    if (e.type === "pointerdown" || e.type === "keydown") e.preventDefault();
    if (e.type === "pointerdown") swallowClick();
    void lockNow();
  };
  const check = () => {
    if (document.visibilityState === "visible" && idle() >= limit) void lockNow();
  };
  const visibility = () => {
    if (document.visibilityState === "hidden") {
      cover(true);
      save();
      return;
    }
    // Timers are throttled in the background, so the time is measured, not counted. Coming back
    // is not input: it must not give whoever holds the device another full timeout.
    if (idle() >= limit) void lockNow();
    else {
      cover(false);
      // The server may have locked it meanwhile (it measures from the last request).
      void queryClient.invalidateQueries({ queryKey: qk.me });
    }
  };
  const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
  for (const e of events) window.addEventListener(e, input, { passive: e === "wheel" || e === "touchstart", capture: true });
  document.addEventListener("visibilitychange", visibility);
  const hide = () => {
    cover(true);
    save();
  };
  window.addEventListener("pagehide", hide);
  const timer = setInterval(check, 10_000);
  // Reloaded, or started again, after the limit: at once.
  if (idle() >= limit) void lockNow();
  return () => {
    for (const e of events) window.removeEventListener(e, input, { capture: true });
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", hide);
    clearInterval(timer);
    cover(false);
  };
}
