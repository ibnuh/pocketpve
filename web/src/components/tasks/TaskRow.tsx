import { memo } from "react";
import { cx } from "../../lib/cx.ts";
import { formatDuration } from "../../lib/format.ts";
import type { PveTask } from "../../lib/pve-types.ts";
import { outcomeLabel, taskOutcome, taskUser } from "../../lib/task-names.ts";
import type { TaskInfo } from "../../lib/task-names.ts";
import { Gap, ListRow } from "../ui/index.ts";
import { OUTCOME_TEXT, TaskStatusIcon } from "./TaskStatus.tsx";

/** "14:05" in the device's locale. */
export function formatClock(epochSeconds: number | undefined): string {
  if (!epochSeconds) return "–";
  return new Date(epochSeconds * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export interface TaskRowProps {
  task: PveTask;
  info: TaskInfo;
  /** Epoch seconds; only passed to running rows so finished ones never re-render. */
  now?: number | undefined;
  /** PocketPVE's own API token: its tasks do not name a user. */
  ownUser?: string | undefined;
  /** On or near the first screen: laid out at once. Other rows are skipped until scrolled to
   *  (`row-cv`) and guess their height meanwhile, which would move what is on screen. */
  eager?: boolean | undefined;
}

/** One task: status glyph, human title, guest and another user, start and duration. A word
 *  for the outcome only when it failed or warned. */
export const TaskRow = memo(TaskRowImpl, (a, b) =>
  // `info` is rebuilt on every poll; compare what is rendered.
  a.now === b.now &&
  a.ownUser === b.ownUser &&
  a.eager === b.eager &&
  a.task.upid === b.task.upid &&
  a.task.status === b.task.status &&
  a.task.endtime === b.task.endtime &&
  a.info.title === b.info.title &&
  a.info.guestLabel === b.info.guestLabel,
);

function TaskRowImpl({ task, info, now, ownUser, eager }: TaskRowProps) {
  const outcome = taskOutcome(task.status);
  const running = outcome === "running";
  const start = task.starttime;
  const duration = start ? (running ? (now ?? start) - start : (task.endtime ?? start) - start) : undefined;
  const user = taskUser(task);
  // Name in the title -> "CT 104" here; no name -> the title already says it.
  const guestLabel = info.guest?.name?.trim() ? info.guestLabel : undefined;
  const meta = [guestLabel, user !== ownUser && user].filter(Boolean).join(" · ");

  return (
    <ListRow
      {...(eager ? {} : { className: "row-cv desk:[--row-h:50px]" })}
      to={`/tasks/${encodeURIComponent(task.upid)}`}
      leading={<TaskStatusIcon status={task.status} />}
      title={info.title}
      subtitle={
        outcome === "error" ? (
          <>
            <span className="block truncate text-err">{task.status}</span>
            {meta && <span className="num block truncate text-xs text-fg-2">{meta}</span>}
          </>
        ) : outcome === "warning" ? (
          <span className="num">
            <span className={cx("font-medium", OUTCOME_TEXT[outcome])}>{outcomeLabel(task.status)}</span>
            {meta && <><Gap />{meta}</>}
          </span>
        ) : meta ? (
          <span className="num">{meta}</span>
        ) : undefined
      }
      trailing={
        <span className="num block leading-snug">
          <span className="block text-fg">{formatClock(start)}</span>
          <span className={cx("block text-xs", running ? "text-accent" : "text-fg-2")}>{formatDuration(duration)}</span>
        </span>
      }
      chevron
    />
  );
}
