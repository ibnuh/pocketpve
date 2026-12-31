import { CircleCheck, LoaderCircle, Power } from "lucide-react";
import { useNow } from "../lib/hooks.ts";
import { useSession } from "../lib/queries.ts";
import { toast } from "../lib/toast.ts";
import { WAKE_TIMEOUT_MS, useWake, wakeHost, type WakeState } from "../lib/wake.ts";
import { Button, type ButtonProps } from "./ui/index.ts";

/** What the wake is doing, as one short line ("Waiting for the host… 0:42"): `say` changes with
 *  the phase only and is what a screen reader hears, `left` counts down every second beside it. */
export function wakeLine(state: WakeState | undefined, now: number): { say: string; left?: string } | undefined {
  switch (state?.phase) {
    case "sending":
      return { say: "Sending wake packet…" };
    case "waiting": {
      // `now` can lag behind the start by up to one tick.
      const left = Math.ceil(Math.min(WAKE_TIMEOUT_MS, Math.max(0, WAKE_TIMEOUT_MS - (now - state.startedAt))) / 1000);
      return { say: "Packet sent. Waiting for the host…", left: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` };
    }
    case "online":
      return { say: "Host is online" };
    case "timeout":
      return { say: "No answer after 3 minutes. Check the host's BIOS and NIC Wake-on-LAN settings." };
    case "error":
      return { say: state.error ?? "Sending the wake packet failed" };
    default:
      return undefined;
  }
}

interface Props extends Pick<ButtonProps, "size" | "variant" | "full"> {
  hostId: string;
  /** "Send wake packet" for a host that may already be on (Settings); default "Wake host". */
  label?: string;
}

/**
 * Sends a Wake-on-LAN packet to one host and shows the progress: sending, waiting for PVE to
 * answer (up to 3 minutes), online. Renders nothing when the host has no `wol` configured.
 * The state is shared per host, so every button for the same host shows the same progress.
 */
export function WakeHostButton({ hostId, label = "Wake host", variant = "primary", size = "md", full }: Props) {
  const me = useSession();
  const host = me?.hosts?.find((h) => h.id === hostId);
  const state = useWake(hostId);
  const now = useNow(state?.phase === "waiting" ? 1000 : 60_000);
  if (!host?.features.wol) return null;
  const blocked = me?.readOnly ? "PocketPVE is in read-only mode" : undefined;
  // A second packet stays the grey "Send again" while it is out, not the blue "Wake host".
  const waiting = state?.phase === "waiting" || (state?.phase === "sending" && !!state.resend);
  const line = wakeLine(state, now);

  const press = () => {
    wakeHost(hostId).catch((e: Error) => toast(`Could not wake ${host.name}`, { tone: "error", detail: e.message }));
  };

  return (
    <div className={full ? "w-full" : undefined}>
      <Button
        variant={waiting ? "secondary" : variant}
        size={size}
        full={full}
        disabled={!!blocked}
        loading={state?.phase === "sending"}
        title={blocked}
        aria-label={`${waiting ? "Send another" : "Send"} wake packet to ${host.name}`}
        icon={
          state?.phase === "online" ? (
            <CircleCheck size={18} aria-hidden />
          ) : (
            <Power size={18} aria-hidden />
          )
        }
        onClick={press}
      >
        {waiting ? "Send again" : state?.phase === "online" ? "Online" : label}
      </Button>
      {(line || blocked) && (
        <p
          role="status"
          className={`mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed ${state?.phase === "error" || state?.phase === "timeout" ? "text-err" : state?.phase === "online" ? "text-ok" : "text-fg-2"}`}
        >
          {waiting && <LoaderCircle size={14} className="mt-px shrink-0 animate-spin" aria-hidden />}
          <span tabIndex={-1} className="num select-text">
            {line?.say ?? blocked}
            {line?.left && <span aria-hidden> {line.left}</span>}
          </span>
        </p>
      )}
    </div>
  );
}
