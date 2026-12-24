import { LoaderCircle, Play } from "lucide-react";
import { useState } from "react";
import { runPowerAction } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { useStarting } from "../../lib/tasks.ts";
import { IconButton } from "../ui/index.ts";

/** A stopped guest's row control, where a running one has its console. The same call as Start
 *  in GuestActionSheet; the caller leaves it out where that is blocked. */
export function StartButton({ g, name, size = 19, className }: { g: GuestResource; name: string; size?: number; className?: string }) {
  // From the tap until the guest runs, so that a second tap does not start it twice.
  const [sending, setSending] = useState(false);
  const busy = useStarting(g.vmid) || sending;
  return (
    <IconButton
      label={busy ? `Starting ${name}` : `Start ${name}`}
      icon={busy ? <LoaderCircle size={size} className="animate-spin" aria-hidden /> : <Play size={size} aria-hidden />}
      disabled={busy}
      {...(className ? { className } : {})}
      onClick={() => {
        setSending(true);
        void runPowerAction(g, "start").finally(() => setSending(false));
      }}
    />
  );
}
