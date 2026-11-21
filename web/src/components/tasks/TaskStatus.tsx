import { CircleAlert, CircleCheck, LoaderCircle, TriangleAlert } from "lucide-react";
import { cx } from "../../lib/cx.ts";
import type { Tone } from "../../lib/guests.ts";
import { outcomeLabel, taskOutcome } from "../../lib/task-names.ts";
import type { TaskOutcome } from "../../lib/task-names.ts";

export const OUTCOME_TEXT: Record<TaskOutcome, string> = {
  running: "text-accent",
  ok: "text-ok",
  warning: "text-warn",
  error: "text-err",
};
export const OUTCOME_TONE: Record<TaskOutcome, Tone> = { running: "accent", ok: "ok", warning: "warn", error: "err" };

/** Outcome glyph: a different SHAPE per state (spinner, check, triangle, circled bang),
 *  so it reads without colour. */
export function TaskStatusIcon({ status, size = 18, className }: { status: string | null | undefined; size?: number; className?: string }) {
  const outcome = taskOutcome(status);
  const cls = cx("shrink-0", OUTCOME_TEXT[outcome], className);
  const label = outcome === "error" ? "failed" : outcome;
  switch (outcome) {
    case "running":
      return <LoaderCircle size={size} className={cx(cls, "animate-spin")} role="img" aria-label={label} />;
    case "ok":
      return <CircleCheck size={size} className={cls} role="img" aria-label={label} />;
    case "warning":
      return <TriangleAlert size={size} className={cls} role="img" aria-label={label} />;
    default:
      return <CircleAlert size={size} className={cls} role="img" aria-label={label} />;
  }
}

/** Icon + words in a pill, for headers. Long exit texts are shown separately. */
export function TaskStatusBadge({ status }: { status: string | null | undefined }) {
  const outcome = taskOutcome(status);
  const soft: Record<TaskOutcome, string> = {
    running: "bg-accent-soft text-accent",
    ok: "bg-ok-soft text-ok",
    warning: "bg-warn-soft text-warn",
    error: "bg-err-soft text-err",
  };
  return (
    <span className={cx("inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-xs font-medium", soft[outcome])}>
      <TaskStatusIcon status={status} size={13} />
      {outcome === "error" ? "Failed" : outcomeLabel(status)}
    </span>
  );
}
