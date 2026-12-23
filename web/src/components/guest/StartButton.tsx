import { Play } from "lucide-react";
import { useState } from "react";
import { runPowerAction } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { IconButton } from "../ui/index.ts";

/** A stopped guest's row control, where a running one has its console. The same call as Start
 *  in GuestActionSheet; the caller leaves it out where that is blocked. */
export function StartButton({ g, name, size = 19, className }: { g: GuestResource; name: string; size?: number; className?: string }) {
  // Only while the request is on its way, so a double tap does not start twice.
  const [sending, setSending] = useState(false);
  return (
    <IconButton
      label={`Start ${name}`}
      icon={<Play size={size} aria-hidden />}
      disabled={sending}
      {...(className ? { className } : {})}
      onClick={() => {
        setSending(true);
        void runPowerAction(g, "start").finally(() => setSending(false));
      }}
    />
  );
}
