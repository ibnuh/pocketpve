import { Hand } from "lucide-react";
import { Link } from "react-router";
import { usePendingApprovals } from "../lib/agents.ts";

/** Header button to /approvals, shown only while an agent's request waits for the owner. */
export function ApprovalsButton() {
  const count = usePendingApprovals();
  if (!count) return null;
  const label = `Approvals, ${count} waiting`;
  return (
    <Link
      to="/approvals"
      aria-label={label}
      title={label}
      className="relative inline-flex size-touch shrink-0 items-center justify-center rounded-control text-warn transition-colors duration-100 active:bg-surface-2"
    >
      <Hand size={21} aria-hidden />
      <span className="num absolute top-1.5 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-10 font-bold text-surface" aria-hidden>
        {count}
      </span>
    </Link>
  );
}
