import { RotateCw } from "lucide-react";
import type { RebootStatus } from "../../lib/pve-types.ts";
import { Button } from "../ui/index.ts";

/** Opens the node's reboot confirmation (OverviewTab's power section reads `power=reboot`). */
export const REBOOT_LINK = "/node?power=reboot";

export function rebootReason(r: RebootStatus): string {
  const parts: string[] = [];
  if (r.kernelPending && r.newestKernel) parts.push(`Kernel ${r.newestKernel} is installed, but ${r.runningKernel ?? "an older one"} is running.`);
  if (r.flag) {
    const pkgs = r.packages.slice(0, 4).join(", ");
    const more = r.packages.length > 4 ? ` and ${r.packages.length - 4} more` : "";
    parts.push(pkgs ? `Updated packages ask for a restart: ${pkgs}${more}.` : "Updated packages ask for a restart.");
  }
  return parts.join(" ") || "The host asks for a restart.";
}

/** "Reboot required" with the reason and a way to the (confirm-protected) reboot. */
export function RebootBanner({ status, className }: { status: RebootStatus; className?: string }) {
  return (
    <div className={className}>
      <div className="flex items-start gap-3 rounded-control bg-warn-soft p-3 text-warn">
        <RotateCw size={18} className="mt-0.5 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="text-15 font-semibold">Reboot required</div>
          <p className="text-13 leading-snug [overflow-wrap:anywhere]">{rebootReason(status)}</p>
        </div>
      </div>
      <Button className="mt-2.5" full variant="danger-soft" to={REBOOT_LINK} icon={<RotateCw size={17} aria-hidden />}>
        Reboot node…
      </Button>
    </div>
  );
}
