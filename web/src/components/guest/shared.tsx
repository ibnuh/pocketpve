import { Info, ShieldAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { useGuestConfig, useGuestInterfaces, useGuestStatus, type GuestRef } from "../../lib/guest-queries.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { isRunning } from "../../lib/guests.ts";
import { toast } from "../../lib/toast.ts";
import { agentEnabled } from "./parse.ts";

/** What every tab of the guest screen receives. */
export interface GuestTabProps {
  /** Live object from the shared resources poll. */
  g: GuestResource;
  /** Stable {node, type, vmid} for query keys. */
  gref: GuestRef;
  /** Why config/power/delete mutations are refused, if they are (read-only, protected). */
  block: string | undefined;
}

/** The guest's interfaces, and whether they can be asked for at all: a VM needs its agent.
 *  The header chip and the Summary tab share these queries. */
export function useGuestAddresses(g: GuestResource, gref: GuestRef) {
  const status = useGuestStatus(gref).data;
  const { data: config, isPending: configPending } = useGuestConfig(gref);
  const paused = g.type === "qemu" && (status?.qmpstatus === "paused" || g.status === "paused");
  const hasAgent = g.type === "qemu" && (agentEnabled(config?.agent) || status?.agent === 1);
  const up = isRunning(g) && !paused;
  const wantIps = up && (g.type === "lxc" || hasAgent);
  const ifQ = useGuestInterfaces(gref, wantIps);
  // Until the configuration is here, "no agent" is not known either.
  const agentUnknown = g.type === "qemu" && !hasAgent && configPending;
  /** The addresses may still come: neither "none" nor "enable the agent" can be said yet. */
  const pending = up && (agentUnknown || (wantIps && ifQ.isPending));
  return { paused, hasAgent, wantIps, ifQ, pending };
}

/** Inline message strip: a warning, a hint, or the reason something is disabled. */
export function Notice({
  tone = "info",
  children,
  className,
  copyable,
}: {
  tone?: "info" | "warn" | "blocked";
  children: ReactNode;
  className?: string;
  /** The text can be selected on touch (server errors). */
  copyable?: boolean;
}) {
  const Icon = tone === "info" ? Info : tone === "warn" ? TriangleAlert : ShieldAlert;
  return (
    <div
      className={cx(
        "flex gap-2.5 rounded-control p-3 text-13 leading-snug",
        tone === "info" ? "bg-surface-2 text-fg-2" : "bg-warn-soft text-warn",
        className,
      )}
    >
      <Icon size={16} className="mt-0.5 shrink-0" aria-hidden />
      <div tabIndex={copyable ? -1 : undefined} className={cx("min-w-0 flex-1", copyable && "select-text")}>{children}</div>
    </div>
  );
}

/** Small text button for a Section's `action` slot. 44px tall via the -my-3 margin
 *  trick, and 44px+ wide via the before layer: it reaches 6px past the text on both
 *  sides, still clear of a second action button across the header's 12px gap. */
export function SectionButton({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="relative -my-3 min-h-touch rounded-chip pl-3 text-13 font-medium text-accent before:absolute before:-inset-x-1.5 before:inset-y-0 disabled:opacity-45"
    >
      {children}
    </button>
  );
}

/** Copy to the clipboard, also on plain-http LAN origins where the async API is absent. */
export async function copyText(text: string, what = text): Promise<void> {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
  }
  if (ok) toast(`Copied ${what}`, { tone: "ok", durationMs: 1800 });
  else toast("Could not copy", { tone: "error", detail: text });
}
