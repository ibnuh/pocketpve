/** Live tail of a firewall log (guest or node). The log is read with `start`/`limit`:
 *  the first load pages forward to the end and keeps the tail, then each poll asks for
 *  what follows the last line (overlapping it by one, so a rotated file is noticed and
 *  read again from the start). */
import { useCallback, useEffect, useRef, useState } from "react";
import { pve } from "./api.ts";
import { advanceTail, parseFwLogLine, pollStart, START_CURSOR } from "./firewall-log.ts";
import type { FwLogLine, FwLogRow, TailCursor } from "./firewall-log.ts";

const PAGE = 500;
const MAX_PAGES = 40;
/** Lines kept on screen. */
export const LOG_CAP = 1500;
export const FOLLOW_MS = 4000;

export interface FwLogState {
  lines: FwLogLine[];
  status: "loading" | "ready" | "error";
  error?: unknown;
  busy: boolean;
  updatedAt: number;
  /** The first load stopped before the end (MAX_PAGES): older lines were skipped. */
  truncated: boolean;
}

const EMPTY: FwLogState = { lines: [], status: "loading", busy: false, updatedAt: 0, truncated: false };

/** `path` is the PVE log path (`nodes/<n>/firewall/log` or the guest's); undefined pauses. */
export function useFirewallLog(path: string | undefined, follow: boolean): FwLogState & { reload: () => void } {
  const [state, setState] = useState<FwLogState>(EMPTY);
  const ref = useRef<{ gen: number; cursor: TailCursor; busy: boolean }>({ gen: 0, cursor: START_CURSOR, busy: false });

  const fetchMore = useCallback(
    async (initial: boolean) => {
      const p = ref.current;
      if (!path || p.busy) return;
      p.busy = true;
      const gen = p.gen;
      setState((s) => ({ ...s, busy: true }));
      try {
        let fresh: FwLogRow[] = [];
        let truncated = false;
        let reset = initial;
        // Kept only once the whole read worked, or a failed one would skip or repeat lines.
        let cursor = reset ? START_CURSOR : p.cursor;
        for (let pages = 0; ; pages++) {
          const rows = await pve.get<FwLogRow[]>(path, { start: pollStart(cursor), limit: PAGE });
          if (gen !== p.gen) return;
          const step = advanceTail(cursor, Array.isArray(rows) ? rows : []);
          if (step.reset) {
            // Rotated: start over once, from line 0.
            if (reset) break;
            reset = true;
            cursor = START_CURSOR;
            fresh = [];
            continue;
          }
          cursor = step.cursor;
          fresh = [...fresh, ...step.fresh].slice(-LOG_CAP);
          if ((Array.isArray(rows) ? rows.length : 0) < PAGE) break;
          if (pages + 1 >= MAX_PAGES) {
            truncated = true;
            break;
          }
        }
        p.cursor = cursor;
        const parsed = fresh.map(parseFwLogLine);
        setState((s) => ({
          lines: reset ? parsed : [...s.lines, ...parsed].slice(-LOG_CAP),
          status: "ready",
          busy: false,
          updatedAt: Date.now(),
          truncated: truncated || (!reset && s.truncated),
        }));
      } catch (error) {
        if (gen !== p.gen) return;
        setState((s) => (s.status === "ready" ? { ...s, busy: false } : { ...s, status: "error", error, busy: false }));
      } finally {
        if (gen === p.gen) p.busy = false;
      }
    },
    [path],
  );

  useEffect(() => {
    const p = ref.current;
    p.gen++;
    p.busy = false;
    p.cursor = START_CURSOR;
    setState(EMPTY);
    void fetchMore(true);
    return () => {
      p.gen++;
    };
  }, [fetchMore]);

  useEffect(() => {
    if (!follow) return;
    const tick = () => {
      if (document.visibilityState === "visible") void fetchMore(false);
    };
    const id = setInterval(tick, FOLLOW_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [follow, fetchMore]);

  const reload = useCallback(() => {
    ref.current.gen++;
    ref.current.busy = false;
    void fetchMore(true);
  }, [fetchMore]);

  return { ...state, reload };
}
