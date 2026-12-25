import { CircleAlert, CircleCheck, ListChecks, LoaderCircle, TriangleAlert } from "lucide-react";
import { formatDateTime, formatDuration } from "../../lib/format.ts";
import { useGuestTasks } from "../../lib/guest-queries.ts";
import { useNow } from "../../lib/hooks.ts";
import type { PveTask } from "../../lib/pve-types.ts";
import { isFailedTask, isRunningTask } from "../../lib/queries.ts";
import { taskInfo } from "../../lib/task-names.ts";
import { Card, EmptyState, ErrorState, Gap, ListRow, Section, SkeletonRows } from "../ui/index.ts";
import type { GuestTabProps } from "./shared.tsx";

function TaskRow({ t, now }: { t: PveTask; now: number }) {
  const running = isRunningTask(t);
  const failed = isFailedTask(t);
  const warned = !!t.status && /^WARNINGS/i.test(t.status);
  const who = t.tokenid ? t.tokenid : t.user;
  const duration = t.starttime ? (running ? now / 1000 - t.starttime : (t.endtime ?? t.starttime) - t.starttime) : undefined;
  return (
    <ListRow
      to={`/tasks/${encodeURIComponent(t.upid)}`}
      chevron
      leading={
        running ? (
          <LoaderCircle size={18} className="animate-spin text-accent" aria-label="running" />
        ) : failed ? (
          <CircleAlert size={18} className="text-err" aria-label="failed" />
        ) : warned ? (
          <TriangleAlert size={18} className="text-warn" aria-label="finished with warnings" />
        ) : (
          <CircleCheck size={18} className="text-ok" aria-label="OK" />
        )
      }
      title={taskInfo({ type: t.type }).action.replace(/ of$/, "")}
      subtitle={
        <>
          <span className="num block truncate">
            {formatDateTime(t.starttime)}
            {who ? <><Gap />{who}</> : null}
          </span>
          {failed && <span className="block truncate text-err">{t.status}</span>}
          {warned && <span className="block truncate text-warn">{t.status?.replace(/^WARNINGS:\s*/i, "warnings: ")}</span>}
        </>
      }
      trailing={<span className="num">{running ? "running" : formatDuration(duration)}</span>}
    />
  );
}

export function TasksTab({ gref }: GuestTabProps) {
  const q = useGuestTasks(gref);
  const now = useNow(5000);
  if (!q.data) {
    return q.isError ? (
      <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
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
      <Card pad="none">
        {q.data.map((t) => (
          <TaskRow key={t.upid} t={t} now={now} />
        ))}
      </Card>
    </Section>
  );
}
