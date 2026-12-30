import { CircleAlert, CircleCheck, ListChecks, LoaderCircle, TriangleAlert } from "lucide-react";
import { DASH, formatDateTime, formatDuration } from "../../lib/format.ts";
import { useGuestTasks } from "../../lib/guest-queries.ts";
import { useNow } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import type { PveTask } from "../../lib/pve-types.ts";
import { isFailedTask, isRunningTask } from "../../lib/queries.ts";
import { taskInfo } from "../../lib/task-names.ts";
import { Card, DataTable, EmptyState, ErrorState, Gap, ListRow, Section, SkeletonRows } from "../ui/index.ts";
import type { GuestTabProps } from "./shared.tsx";

/** What a task's row says besides its name, on the phone and in the table. */
function outcome(t: PveTask, now: number) {
  const running = isRunningTask(t);
  const failed = isFailedTask(t);
  const warned = !!t.status && /^WARNINGS/i.test(t.status);
  const who = t.tokenid ? t.tokenid : t.user;
  const duration = t.starttime ? (running ? now / 1000 - t.starttime : (t.endtime ?? t.starttime) - t.starttime) : undefined;
  const icon = running ? (
    <LoaderCircle size={18} className="shrink-0 animate-spin text-accent" aria-label="running" />
  ) : failed ? (
    <CircleAlert size={18} className="shrink-0 text-err" aria-label="failed" />
  ) : warned ? (
    <TriangleAlert size={18} className="shrink-0 text-warn" aria-label="finished with warnings" />
  ) : (
    <CircleCheck size={18} className="shrink-0 text-ok" aria-label="OK" />
  );
  const warnings = t.status?.replace(/^WARNINGS:\s*/i, "warnings: ");
  return { running, failed, warned, warnings, who, duration, icon };
}

const action = (t: PveTask) => taskInfo({ type: t.type }).action.replace(/ of$/, "");
const taskPath = (t: PveTask) => `/tasks/${encodeURIComponent(t.upid)}`;

/** The `desk:` list: one line per task. */
function TaskTable({ rows, now }: { rows: PveTask[] | undefined; now: number }) {
  return (
    <DataTable
      label="Tasks"
      rows={rows}
      rowKey={(t) => t.upid}
      to={taskPath}
      skeleton={6}
      columns={[
        {
          key: "task",
          label: "Task",
          className: "w-64",
          sort: action,
          render: (t) => (
            <span className="flex items-center gap-2.5">
              {outcome(t, now).icon}
              <span className="truncate">{action(t)}</span>
            </span>
          ),
        },
        {
          key: "status",
          label: "Result",
          sort: (t) => t.status,
          render: (t) => {
            const o = outcome(t, now);
            return o.running ? "running" : o.failed ? <span className="text-err" title={t.status}>{t.status}</span> : o.warned ? <span className="text-warn" title={t.status}>{o.warnings}</span> : "OK";
          },
        },
        { key: "start", label: "Started", className: "w-40", sort: (t) => t.starttime, render: (t) => <span className="num">{formatDateTime(t.starttime)}</span> },
        { key: "duration", label: "Duration", className: "w-28", align: "right", sort: (t) => outcome(t, now).duration, render: (t) => (isRunningTask(t) ? DASH : formatDuration(outcome(t, now).duration)) },
        { key: "user", label: "User", className: "hidden w-52 @3xl:table-cell", sort: (t) => outcome(t, now).who, render: (t) => outcome(t, now).who },
      ]}
    />
  );
}

function TaskRow({ t, now }: { t: PveTask; now: number }) {
  const { running, failed, warned, warnings, who, duration, icon } = outcome(t, now);
  return (
    <ListRow
      to={taskPath(t)}
      chevron
      leading={icon}
      title={action(t)}
      subtitle={
        <>
          <span className="num block truncate">
            {formatDateTime(t.starttime)}
            {who ? <><Gap />{who}</> : null}
          </span>
          {failed && <span className="block truncate text-err">{t.status}</span>}
          {warned && <span className="block truncate text-warn">{warnings}</span>}
        </>
      }
      trailing={<span className="num">{running ? "running" : formatDuration(duration)}</span>}
    />
  );
}

export function TasksTab({ gref }: GuestTabProps) {
  const q = useGuestTasks(gref);
  const now = useNow(5000);
  const desk = useDesk();
  if (!q.data) {
    return q.isError ? (
      <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
    ) : desk ? (
      // Under the line the count comes to.
      <Section title="Tasks">
        <TaskTable rows={undefined} now={now} />
      </Section>
    ) : (
      <Card pad="none">
        <SkeletonRows count={6} />
      </Card>
    );
  }
  if (q.data.length === 0) {
    return <EmptyState icon={<ListChecks size={22} aria-hidden />} title="No tasks yet" description="Starts, backups, snapshots and console sessions of this guest show up here." />;
  }
  return (
    <Section title={q.data.length >= 30 ? "Last 30 tasks" : `${q.data.length} recent ${q.data.length === 1 ? "task" : "tasks"}`}>
      {desk ? (
        <TaskTable rows={q.data} now={now} />
      ) : (
        <Card pad="none">
          {q.data.map((t) => (
            <TaskRow key={t.upid} t={t} now={now} />
          ))}
        </Card>
      )}
    </Section>
  );
}
