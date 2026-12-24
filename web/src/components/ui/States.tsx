import { CloudOff, Inbox, RotateCw, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { explainError } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { Button } from "./Button.tsx";

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  /** A Button to get out of the empty state (clear filters, create). */
  action?: ReactNode;
  /** One quiet row instead of a centred block: for a section that is normally empty
   *  ("Nothing resolved this week"), where a big message would outweigh the real content. */
  compact?: boolean;
  className?: string;
}

/** Centered message for "nothing here" (no results, no snapshots yet). */
export function EmptyState({ icon, title, description, action, compact, className }: EmptyStateProps) {
  if (compact) {
    return (
      <div className={cx("flex min-h-14 items-center gap-3 px-gutter py-3", className)}>
        <span className="flex shrink-0 text-fg-3">{icon ?? <Inbox size={18} aria-hidden />}</span>
        <div className="min-w-0 flex-1">
          <div className="text-13 text-fg-2">{title}</div>
          {description && <p className="mt-0.5 text-xs leading-relaxed text-fg-3">{description}</p>}
        </div>
        {action}
      </div>
    );
  }
  return (
    <div className={cx("flex flex-col items-center px-6 py-10 text-center", className)}>
      <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-surface-2 text-fg-3">
        {icon ?? <Inbox size={22} aria-hidden />}
      </div>
      <div className="text-15 font-semibold">{title}</div>
      {description && <p className="mt-1 max-w-xs text-13 leading-relaxed text-fg-2">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export interface ErrorStateProps {
  /** The thrown error (ApiError or anything). */
  error: unknown;
  /** Usually `query.refetch`. */
  onRetry?: () => void;
  title?: string;
  retrying?: boolean;
  className?: string;
}

/** Failed-to-load block with the server's message and a retry button. Use it only when
 *  there is NO data to show; with stale data keep rendering it and let the shell's
 *  connection banner report the problem. */
export function ErrorState({ error, onRetry, title, retrying, className }: ErrorStateProps) {
  const { text, code, silent } = explainError(error);
  return (
    <div role="alert" className={cx("flex flex-col items-center px-6 py-10 text-center", className)}>
      <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-err-soft text-err">
        {silent ? <CloudOff size={22} aria-hidden /> : <TriangleAlert size={22} aria-hidden />}
      </div>
      <div className="text-15 font-semibold">{title ?? (silent === "server" ? "Cannot reach PocketPVE" : silent ? "Proxmox is not answering" : "Could not load")}</div>
      <p tabIndex={-1} className="mt-1 max-w-xs select-text break-words text-13 leading-relaxed text-fg-2">
        {silent === "server" ? "Check Wi-Fi or VPN." : text}
        {code && <span className="num mt-1 block text-xs text-fg-3">{code}</span>}
      </p>
      {onRetry && (
        <Button className="mt-4" onClick={onRetry} loading={retrying} icon={<RotateCw size={16} />}>
          Retry
        </Button>
      )}
    </div>
  );
}
