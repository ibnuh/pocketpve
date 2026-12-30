import { formatDuration } from "../../lib/format.ts";
import type { PveTask } from "../../lib/pve-types.ts";
import { isRunningTask } from "../../lib/queries.ts";
import { outcomeLabel, taskInfo, taskOutcome, taskUser } from "../../lib/task-names.ts";
import type { TaskInfo } from "../../lib/task-names.ts";
import { DataTable } from "../ui/index.ts";
import { formatClock } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatus.tsx";

interface Row {
  task: PveTask;
  info: TaskInfo;
}

const duration = ({ task }: Row, now: number) =>
  task.starttime ? (isRunningTask(task) ? now : (task.endtime ?? task.starttime)) - task.starttime : undefined;

/** The task history at `desk:`: one line per task under day headings (the running ones first),
 *  until a column heading sorts it. */
export function TaskTable({
  tasks,
  guests,
  now,
  ownUser,
  group,
}: {
  /** undefined: still loading. Newest first, the running ones before the rest. */
  tasks: PveTask[] | undefined;
  guests: Parameters<typeof taskInfo>[1];
  /** Epoch seconds. */
  now: number;
  /** PocketPVE's own API token: its tasks are named after the app. */
  ownUser: string | undefined;
  group: (task: PveTask) => string;
}) {
  const rows = tasks?.map((task) => ({ task, info: taskInfo(task, guests) }));
  const user = ({ task }: Row) => (taskUser(task) === ownUser ? "PocketPVE" : taskUser(task));
  return (
    <DataTable
      label="Tasks"
      rows={rows}
      skeleton={14}
      rowKey={(r) => r.task.upid}
      to={(r) => `/tasks/${encodeURIComponent(r.task.upid)}`}
      group={(r) => group(r.task)}
      columns={[
        {
          key: "task",
          label: "Task",
          sort: (r) => r.info.title,
          render: (r) => (
            <span className="flex items-center gap-2.5">
              <TaskStatusIcon status={r.task.status} size={16} />
              <span className="truncate" title={r.info.title}>{r.info.title}</span>
            </span>
          ),
        },
        // The title names a guest by its name; this is its id. Empty where the title has it all.
        { key: "guest", label: "Guest", className: "w-24", sort: (r) => r.info.vmid, render: (r) => r.info.guestLabel },
        { key: "user", label: "User", className: "hidden w-36 @5xl:table-cell", sort: user, render: user },
        { key: "start", label: "Started", align: "right", className: "w-24", sort: (r) => r.task.starttime, render: (r) => formatClock(r.task.starttime) },
        {
          key: "duration",
          label: "Duration",
          align: "right",
          className: "w-28",
          sort: (r) => duration(r, now),
          render: (r) => <span className={isRunningTask(r.task) ? "text-accent" : undefined}>{formatDuration(duration(r, now))}</span>,
        },
        {
          key: "result",
          label: "Result",
          className: "w-[30%]",
          sort: (r) => (taskOutcome(r.task.status) === "ok" ? undefined : r.task.status),
          render: (r) => {
            const outcome = taskOutcome(r.task.status);
            if (outcome === "error")
              return (
                <span className="text-err" title={r.task.status}>
                  <span className="font-medium">Failed</span> · {r.task.status}
                </span>
              );
            if (outcome === "warning") return <span className="font-medium text-warn">{outcomeLabel(r.task.status)}</span>;
            return outcome === "running" ? <span className="text-accent">Running</span> : null;
          },
        },
      ]}
    />
  );
}
