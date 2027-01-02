import { useCallback, useEffect, useRef, useState } from "react";
import type { TermState } from "../../lib/term-socket.ts";

/** Seconds before each automatic try after an unexpected drop. */
export const RECONNECT_DELAYS = [1, 3, 6, 12] as const;

export interface Reconnect {
  /** The countdown to the next try. */
  retry: { seconds: number; attempt: number } | undefined;
  /** Every try failed. */
  exhausted: boolean;
  /** Stops the countdown. */
  stop: () => void;
  /** Another target: nothing is known about it yet. */
  start: () => void;
  /** The user connects by hand: counts from the start again. */
  reset: () => void;
  /** The user ends the session: it stays closed. */
  leave: () => void;
}

/** Connects again after an established session dropped, never after the user or the shell ended
 *  it, nor when `enabled` is false (a command that must not run twice). */
export function useReconnect(state: TermState, enabled: boolean, connect: () => void): Reconnect {
  const left = useRef(false);
  const hadConnected = useRef(false);
  const attempts = useRef(0);
  const [retry, setRetry] = useState<Reconnect["retry"]>(undefined);
  const [exhausted, setExhausted] = useState(false);
  const connectRef = useRef(connect);
  connectRef.current = connect;

  const stop = useCallback(() => setRetry(undefined), []);
  const again = useCallback(() => {
    attempts.current = 0;
    setRetry(undefined);
    setExhausted(false);
  }, []);
  const reset = useCallback(() => {
    left.current = false;
    again();
  }, [again]);
  const start = useCallback(() => {
    hadConnected.current = false;
    reset();
  }, [reset]);
  const leave = useCallback(() => {
    left.current = true;
    setRetry(undefined);
  }, []);

  useEffect(() => {
    if (state.status === "connected") {
      hadConnected.current = true;
      again();
      return;
    }
    if (state.status !== "closed" || !enabled || left.current || !hadConnected.current) return;
    // Clean shell exit (e.g. user ran `exit`) should stay closed.
    if (state.wasConnected && state.reason === "Session ended") return;
    const seconds = RECONNECT_DELAYS[attempts.current];
    if (seconds !== undefined) setRetry({ seconds, attempt: attempts.current + 1 });
    else {
      setRetry(undefined);
      setExhausted(true);
    }
  }, [state, enabled, again]);

  // 1-second countdown.
  useEffect(() => {
    if (!retry) return;
    if (retry.seconds <= 0) {
      setRetry(undefined);
      attempts.current = retry.attempt;
      connectRef.current();
      return;
    }
    const id = window.setTimeout(() => setRetry((cur) => (cur ? { ...cur, seconds: cur.seconds - 1 } : undefined)), 1000);
    return () => window.clearTimeout(id);
  }, [retry]);

  // A phone drops the connection of an app in the background, and tries made meanwhile are
  // wasted: when the user is back, or the network is, connect at once and count from the start.
  const wantsBack = retry !== undefined || exhausted;
  useEffect(() => {
    if (!wantsBack) return;
    const back = () => {
      if (document.visibilityState !== "visible") return;
      setExhausted(false);
      setRetry({ seconds: 0, attempt: 1 });
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("online", back);
    };
  }, [wantsBack]);

  return { retry, exhausted, stop, start, reset, leave };
}
