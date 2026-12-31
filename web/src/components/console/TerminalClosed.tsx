import { RotateCw, Unplug } from "lucide-react";
import type { TermState } from "../../lib/term-socket.ts";
import { Button } from "../ui/index.ts";
import { ConsoleOverlay } from "./ConsoleFrame.tsx";
import { RECONNECT_DELAYS } from "./useReconnect.ts";
import type { Reconnect } from "./useReconnect.ts";

type Closed = Extract<TermState, { status: "closed" }>;

/** A command that runs once (the upgrade), not a shell: when it ends there is no Reconnect,
 *  which would run it again, but a way back. `onEnd` runs once when the session closes. */
export interface OneShot {
  endedTitle: string;
  doneLabel: string;
  doneTo: string;
  onEnd?: () => void;
}

/** No scrim: the last lines of the output are what the user wants to read now. */
export function CommandEnded({ closed, oneShot, onHide }: { closed: Closed; oneShot: OneShot; onHide: () => void }) {
  return (
    <div className="absolute inset-x-0 top-2 z-10 flex justify-center px-3">
      <div role="status" className="w-full max-w-sm animate-pop-in rounded-card border border-line-strong bg-surface p-3 shadow-pop">
        <h2 className="text-15 font-semibold">{closed.wasConnected ? oneShot.endedTitle : "Could not start"}</h2>
        <p tabIndex={-1} className="mt-0.5 select-text break-words text-13 leading-snug text-fg-2">{closed.reason}</p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Button size="sm" variant="secondary" onClick={onHide}>
            Read output
          </Button>
          <Button size="sm" variant="primary" to={oneShot.doneTo}>
            {oneShot.doneLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface DisconnectedProps extends Pick<Reconnect, "retry" | "exhausted"> {
  closed: Closed;
  onStop: () => void;
  onReconnect: () => void;
}

/** Why the session is over, the countdown to the next try, and a way to connect now. */
export function Disconnected({ closed, retry, exhausted, onStop, onReconnect }: DisconnectedProps) {
  return (
    <ConsoleOverlay>
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-off-soft text-fg-2">
          <Unplug size={18} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-15 font-semibold">{closed.wasConnected ? "Disconnected" : "Could not connect"}</h2>
          <p tabIndex={-1} className="mt-0.5 select-text break-words text-13 leading-snug text-fg-2">{closed.reason}</p>
          {/* For a screen reader: once per try, not once a second. */}
          <p role="status" className="sr-only">
            {retry ? `Reconnecting, attempt ${retry.attempt} of ${RECONNECT_DELAYS.length}` : exhausted ? "Automatic reconnect stopped" : ""}
          </p>
          {retry && (
            <p aria-hidden className="num mt-1.5 text-13 font-medium text-fg">
              Reconnecting in {retry.seconds} s (attempt {retry.attempt} of {RECONNECT_DELAYS.length})
            </p>
          )}
          {!retry && exhausted && (
            <p className="num mt-1.5 text-13 text-fg-3">
              Automatic reconnect stopped after {RECONNECT_DELAYS.length} attempts.
            </p>
          )}
        </div>
      </div>
      {retry ? (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Button variant="secondary" full onClick={onStop}>
            Stop retrying
          </Button>
          <Button variant="primary" full icon={<RotateCw size={18} aria-hidden />} onClick={onReconnect}>
            Reconnect now
          </Button>
        </div>
      ) : (
        <Button variant="primary" full className="mt-3" icon={<RotateCw size={18} aria-hidden />} onClick={onReconnect}>
          Reconnect
        </Button>
      )}
    </ConsoleOverlay>
  );
}
