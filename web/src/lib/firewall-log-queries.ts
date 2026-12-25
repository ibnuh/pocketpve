/** Live tail of a firewall log (guest or node). The log is read with `start`/`limit`:
 *  the first load skips to the end and keeps the tail, then each poll asks for
 *  what follows the last line (overlapping it by one, so a rotated file is noticed and
 *  read again from the start). */
import { useCallback, useEffect, useRef, useState } from "react";
import { pve } from "./api.ts";
import { LOG_CAP, parseFwLogLine, readTail, START_CURSOR } from "./firewall-log.ts";
import type { FwLogLine, TailCursor } from "./firewall-log.ts";

export const FOLLOW_MS = 4000;

export interface FwLogState {
  lines: FwLogLine[];
  status: "loading" | "ready" | "error";
  error?: unknown;
  busy: boolean;
  updatedAt: number;
  /** The log has lines before the first one here (at most LOG_CAP are kept). */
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
        const { fresh, cursor, replace } = await readTail(
          async (start, limit) => {
            const page = await pve.getWithTotal(path, { start, limit });
            if (gen !== p.gen) throw new Error("No longer shown"); // ends the reads
            return page;
          },
          initial ? START_CURSOR : p.cursor,
        );
        // Kept only once the whole read worked, or a failed one would skip or repeat lines.
        p.cursor = cursor;
        const parsed = fresh.map(parseFwLogLine);
        setState((s) => {
          const lines = replace ? parsed : [...s.lines, ...parsed].slice(-LOG_CAP);
          return { lines, status: "ready", busy: false, updatedAt: Date.now(), truncated: (lines[0]?.n ?? 1) > 1 };
        });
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
