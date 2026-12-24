import { Info } from "lucide-react";
import { Link } from "react-router";
import { useSession } from "../../lib/queries.ts";

/**
 * Shown on a node other than the one behind SSH_TARGET: temperatures, the reboot check, the
 * root shell and one-tap upgrades come over SSH from that node only. Says so instead of
 * showing the local node's readings under another node's name. Nothing without SSH.
 */
export function RemoteNodeNote({ node, local }: { node: string; local: string | undefined }) {
  const me = useSession();
  const ssh = !!me && (me.features.sensors || me.features.nodeShell === "ssh" || me.features.upgrade);
  if (!ssh) return null;
  return (
    <div className="mb-5 flex gap-2.5 rounded-card bg-surface-2 p-3 text-13 leading-snug text-fg-2">
      <Info size={16} className="mt-0.5 shrink-0" aria-hidden />
      <p className="min-w-0">
        Temperatures, the reboot check, the root shell and upgrades work over SSH, which reaches{" "}
        {local ? (
          <Link to="/node" className="tap-area font-mono font-medium text-accent">
            {local}
          </Link>
        ) : (
          "the node behind SSH_TARGET"
        )}{" "}
        only. On <span className="font-mono">{node}</span> they are not shown, and the shell is PVE&apos;s login prompt.
      </p>
    </div>
  );
}
