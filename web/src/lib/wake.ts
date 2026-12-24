/** Wake-on-LAN from the app: send the packet, then poll the host until PVE answers.
 *
 *  The state lives here, keyed by host id, rather than in a component: switching hosts
 *  remounts the shell and closing a sheet unmounts its buttons, and neither may lose a wake
 *  in flight. */
import { useQuery } from "@tanstack/react-query";
import { app, errorMessage } from "./api.ts";
import { overviewKey } from "./overview.ts";
import { pageVisible } from "./page-visible.ts";
import { qk, queryClient } from "./queries.ts";
import { createStore, useStore, type Store } from "./store.ts";

export type WakePhase = "sending" | "waiting" | "online" | "timeout" | "error";

export interface WakeState {
  phase: WakePhase;
  /** When the packet was sent (ms). */
  startedAt: number;
  error?: string;
  /** Sending another packet while waiting for the host. */
  resend?: boolean;
}

/** How long to wait for the host before giving up, and how often to ask. */
export const WAKE_TIMEOUT_MS = 3 * 60_000;
export const WAKE_POLL_MS = 5_000;
/** How long "online" (or a failure) stays on screen before the button returns to normal. */
const SETTLED_MS = 60_000;

export interface WakeDeps {
  send: (id: string) => Promise<unknown>;
  online: (id: string) => Promise<boolean>;
  /** Called once the host answers: refresh whatever showed it as down. */
  onOnline?: (id: string) => void;
  now?: () => number;
  /** Resolves once the page is visible (at once when it already is). */
  visible?: () => Promise<void>;
}

export interface WakeTracker {
  store: Store<Record<string, WakeState>>;
  wake(id: string): Promise<void>;
}

export function createWakeTracker({ send, online, onOnline, now = Date.now, visible = pageVisible }: WakeDeps): WakeTracker {
  const store = createStore<Record<string, WakeState>>({});
  const set = (id: string, state: WakeState | null) =>
    store.set((all) => {
      const next = { ...all };
      if (state) next[id] = state;
      else delete next[id];
      return next;
    });
  const clearLater = (id: string, state: WakeState) =>
    setTimeout(() => {
      if (store.get()[id] === state) set(id, null);
    }, SETTLED_MS);

  async function poll(id: string, state: WakeState): Promise<void> {
    while (store.get()[id] === state) {
      await new Promise((r) => setTimeout(r, WAKE_POLL_MS));
      // Every request counts as use for the app lock: none while nobody can see the page.
      await visible();
      if (store.get()[id] !== state) return;
      let up = false;
      try {
        up = await online(id);
      } catch {
        /* PocketPVE itself unreachable for a moment: keep waiting */
      }
      if (store.get()[id] !== state) return;
      if (up) {
        const done: WakeState = { phase: "online", startedAt: state.startedAt };
        set(id, done);
        onOnline?.(id);
        clearLater(id, done);
        return;
      }
      if (now() - state.startedAt >= WAKE_TIMEOUT_MS) {
        const done: WakeState = { phase: "timeout", startedAt: state.startedAt };
        set(id, done);
        clearLater(id, done);
        return;
      }
    }
  }

  async function wake(id: string): Promise<void> {
    const current = store.get()[id];
    if (current?.phase === "sending") return;
    const sending: WakeState = { phase: "sending", startedAt: now(), ...(current?.phase === "waiting" ? { resend: true } : {}) };
    set(id, sending);
    try {
      await send(id);
    } catch (e) {
      const failed: WakeState = { phase: "error", startedAt: sending.startedAt, error: errorMessage(e) };
      set(id, failed);
      clearLater(id, failed);
      throw e;
    }
    // A second packet while waiting restarts the wait.
    const waiting: WakeState = { phase: "waiting", startedAt: now() };
    set(id, waiting);
    void poll(id, waiting);
  }

  return { store, wake };
}

const path = (id: string, action: string) => `hosts/${encodeURIComponent(id)}/${action}`;

export const hostOnline = async (id: string, signal?: AbortSignal): Promise<boolean> =>
  (await app.get<{ online: boolean }>(path(id, "status"), signal)).online;

const tracker = createWakeTracker({
  send: (id) => app.post(path(id, "wake")),
  online: (id) => hostOnline(id),
  // The session's host list, the woken host's status and (when it is the selected one) its data.
  onOnline: (id) => {
    void queryClient.invalidateQueries({ queryKey: ["hosts", id] });
    void queryClient.invalidateQueries({ queryKey: qk.me });
    void queryClient.invalidateQueries({ queryKey: ["pve"] });
    void queryClient.invalidateQueries({ queryKey: ["host"] });
    void queryClient.invalidateQueries({ queryKey: overviewKey });
  },
});

/** Sends the magic packet and follows the host until it answers (or 3 minutes pass). Rejects
 *  when the server could not send it; the state then says why. */
export const wakeHost = (id: string): Promise<void> => tracker.wake(id);

export function useWake(id: string): WakeState | undefined {
  return useStore(tracker.store)[id];
}

/** Whether PVE on that host answers (`GET /api/hosts/:id/status`), polled while `enabled`. */
export function useHostOnline(id: string, enabled = true, every = 30_000) {
  return useQuery({
    queryKey: ["hosts", id, "online"],
    queryFn: ({ signal }) => hostOnline(id, signal),
    enabled,
    refetchInterval: every,
    staleTime: 10_000,
  });
}
