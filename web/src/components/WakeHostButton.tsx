import { CircleCheck, LoaderCircle, Power, PowerOff } from "lucide-react";
import { useNow } from "../lib/hooks.ts";
import type { HostInfo } from "../lib/pve-types.ts";
import { useSession } from "../lib/queries.ts";
import { toast } from "../lib/toast.ts";
import { WAKE_TIMEOUT_MS, useHostOnline, useWake, wakeHost, type WakeState } from "../lib/wake.ts";
import { Button, Card, type ButtonProps } from "./ui/index.ts";

/** Why this device cannot wake the host, or undefined when it can. */
export function wakeBlock(me: ReturnType<typeof useSession>, host: HostInfo | undefined): string | undefined {
  if (!host?.features.wol) return "Wake-on-LAN is not configured for this host";
  if (me?.readOnly) return "PocketPVE is in read-only mode";
  return undefined;
}

/** What the wake is doing, as one short line ("Waiting for the host… 0:42"). */
export function wakeLabel(state: WakeState | undefined, now: number): string | undefined {
  switch (state?.phase) {
    case "sending":
      return "Sending wake packet…";
    case "waiting": {
      // `now` can lag behind the start by up to one tick.
      const left = Math.ceil(Math.min(WAKE_TIMEOUT_MS, Math.max(0, WAKE_TIMEOUT_MS - (now - state.startedAt))) / 1000);
      return `Packet sent. Waiting for the host… ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    }
    case "online":
      return "Host is online";
    case "timeout":
      return "No answer after 3 minutes. Check the host's BIOS and NIC Wake-on-LAN settings.";
    case "error":
      return state.error ?? "Sending the wake packet failed";
    default:
      return undefined;
  }
}

interface Props extends Pick<ButtonProps, "size" | "variant" | "full" | "className"> {
  hostId: string;
  /** "Send wake packet" for a host that may already be on (Settings); default "Wake host". */
  label?: string;
  /** Show the progress line under the button (default true). */
  progress?: boolean;
}

/**
 * Sends a Wake-on-LAN packet to one host and shows the progress: sending, waiting for PVE to
 * answer (up to 3 minutes), online. Renders nothing when the host has no `wol` configured.
 * The state is shared per host, so every button for the same host shows the same progress.
 */
export function WakeHostButton({ hostId, label = "Wake host", progress = true, variant = "primary", size = "md", full, className }: Props) {
  const me = useSession();
  const host = me?.hosts?.find((h) => h.id === hostId);
  const state = useWake(hostId);
  const now = useNow(state?.phase === "waiting" ? 1000 : 60_000);
  if (!host?.features.wol) return null;
  const blocked = wakeBlock(me, host);
  // A second packet stays the grey "Send again" while it is out, not the blue "Wake host".
  const waiting = state?.phase === "waiting" || (state?.phase === "sending" && !!state.resend);
  const line = wakeLabel(state, now);

  const press = () => {
    wakeHost(hostId).catch((e: Error) => toast(`Could not wake ${host.name}`, { tone: "error", detail: e.message }));
  };

  return (
    <div className={full ? "w-full" : undefined}>
      <Button
        variant={waiting ? "secondary" : variant}
        size={size}
        full={full}
        className={className}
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
      {progress && (line || blocked) && (
        <p
          role="status"
          className={`mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed ${state?.phase === "error" || state?.phase === "timeout" ? "text-err" : state?.phase === "online" ? "text-ok" : "text-fg-2"}`}
        >
          {waiting && <LoaderCircle size={14} className="mt-px shrink-0 animate-spin" aria-hidden />}
          <span tabIndex={-1} className="num select-text">{line ?? blocked}</span>
        </p>
      )}
    </div>
  );
}

/**
 * A card for a host that does not answer, with "Wake host" (Home). Renders nothing unless the
 * host has Wake-on-LAN and `GET /api/hosts/:id/status` says PVE is down, or a wake is under way
 * (or just ended).
 */
export function HostDownCard({ hostId }: { hostId: string }) {
  const me = useSession();
  const host = me?.hosts?.find((h) => h.id === hostId);
  const wol = !!host?.features.wol;
  const online = useHostOnline(hostId, wol).data;
  const state = useWake(hostId);
  if (!host || !wol || (online !== false && !state)) return null;
  const up = state?.phase === "online";
  return (
    <Card className="mb-4 space-y-3">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2 text-fg-2">
          {up ? <Power size={18} className="text-ok" aria-hidden /> : <PowerOff size={18} aria-hidden />}
        </span>
        <div className="min-w-0">
          <p className="text-15 font-medium">{up ? `${host.name} is back online` : `${host.name} is not answering`}</p>
          <p className="text-13 leading-snug text-fg-2">
            {up ? "Proxmox answers again; its data is loading." : "It may be powered off or asleep. Wake-on-LAN can switch it on."}
          </p>
        </div>
      </div>
      <WakeHostButton hostId={hostId} full />
    </Card>
  );
}
