import { CircleSlash, FileQuestion } from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { LogViewer } from "../components/tasks/LogViewer.tsx";
import { TaskStatusBadge } from "../components/tasks/TaskStatus.tsx";
import { Button, Card, ConfirmSheet, EmptyState, ErrorState, KeyValue, Meta, Page, SkeletonRows } from "../components/ui/index.ts";
import { ApiError, pve, pvePath } from "../lib/api.ts";
import { formatDateTime, formatDuration } from "../lib/format.ts";
import { useNow } from "../lib/hooks.ts";
import { useDesk } from "../lib/media.ts";
import { mutationBlock, useGuests, useSession } from "../lib/queries.ts";
import { taskInfo, taskOutcome } from "../lib/task-names.ts";
import type { PageReads } from "../lib/ahead.ts";
import { taskReads, useTaskEndTime, useTaskLog, useTaskStatus } from "../lib/task-queries.ts";
import { parseUpid, runTask } from "../lib/tasks.ts";

export const reads: PageReads = ({ params }) => taskReads(params.upid ?? "");

export default function TaskDetail() {
  const { upid = "" } = useParams();
  // The node comes from the UPID itself, not from the session.
  const parsed = parseUpid(upid);
  const me = useSession();
  const guests = useGuests().data;
  const status = useTaskStatus(upid, parsed);
  const s = status.data;
  const running = s?.status === "running";
  const stopped = s?.status === "stopped";
  const endtime = useTaskEndTime(upid, parsed, stopped);
  const log = useTaskLog(upid, parsed, running, !!s);
  const now = useNow(running ? 1000 : 60_000);
  const [confirmStop, setConfirmStop] = useState(false);
  const desk = useDesk();

  if (!parsed) {
    return (
      <Page back="/tasks" parent={{ label: "Tasks", to: "/tasks" }} title="Task">
        <EmptyState
          icon={<FileQuestion size={22} aria-hidden />}
          title="Not a valid task ID"
          description="This link does not contain a Proxmox task ID (UPID)."
          action={<Button to="/tasks">All tasks</Button>}
        />
      </Page>
    );
  }

  const info = taskInfo({ type: s?.type ?? parsed.type, id: s?.id ?? parsed.id }, guests);
  const user = s?.user ?? parsed.user;
  const start = s?.starttime ?? parsed.starttime;
  const exit = stopped ? (s?.exitstatus ?? "unknown") : undefined;
  const outcome = taskOutcome(exit);
  const elapsed = running ? Math.max(0, Math.floor(now / 1000) - start) : endtime !== undefined ? endtime - start : undefined;
  const notFound = !s && status.error instanceof ApiError && status.error.status >= 400 && status.error.status < 500;

  return (
    <Page
      desk
      back="/tasks"
      parent={{ label: "Tasks", to: "/tasks" }}
      title={info.title}
      actions={
        desk && running ? (
          <Button size="sm" variant="danger-soft" icon={<CircleSlash size={16} aria-hidden />} onClick={() => setConfirmStop(true)}>
            Stop task
          </Button>
        ) : undefined
      }
      subtitle={
        <span className="num">
          {<Meta items={[info.guest?.name?.trim() ? info.guestLabel : undefined, formatDateTime(start)]} />}
        </span>
      }
      flush
    >
      {!s ? (
        notFound ? (
          <EmptyState
            icon={<FileQuestion size={22} aria-hidden />}
            title="Task not found"
            description={`${parsed.node} does not know this task. Old tasks are removed from the history after a while.`}
            action={<Button to="/tasks">All tasks</Button>}
          />
        ) : status.isError ? (
          <ErrorState error={status.error} onRetry={() => void status.refetch()} retrying={status.isFetching} />
        ) : (
          <Card pad="none" className="mx-gutter mt-3">
            <SkeletonRows count={4} />
          </Card>
        )
      ) : (
        <div className="desk:grid desk:grid-cols-[20rem_minmax(0,1fr)] desk:items-start">
          <div className="px-gutter pb-4 pt-3 desk:sticky desk:top-[calc(var(--spacing-header)+var(--sat))] desk:pr-0">
            <Card pad="none">
              <KeyValue
                items={[
                  { label: "Status", value: <TaskStatusBadge status={exit} /> },
                  outcome !== "running" && outcome !== "ok" && {
                    label: "Exit status",
                    value: <span className={outcome === "error" ? "text-err" : "text-warn"}>{exit}</span>,
                    wrap: true,
                  },
                  info.vmid !== undefined && {
                    label: "Guest",
                    value: info.guestPath ? (
                      <Link to={info.guestPath} className="tap-area font-medium text-accent">
                        {info.guest?.name?.trim() ? <Meta items={[info.guest.name.trim(), info.guestLabel]} /> : info.guestLabel}
                      </Link>
                    ) : (
                      `${info.guestLabel} (no longer exists)`
                    ),
                  },
                  { label: "User", value: user, wrap: true },
                  { label: "Node", value: parsed.node, mono: true },
                  { label: "Started", value: formatDateTime(start) },
                  running
                    ? { label: "Elapsed", value: formatDuration(elapsed) }
                    : { label: "Ended", value: endtime !== undefined ? formatDateTime(endtime) : undefined },
                  !running && { label: "Duration", value: formatDuration(elapsed) },
                  { label: "Process ID", value: s.pid ?? parsed.pid, mono: true },
                  { label: "UPID", value: <span className="text-2xs text-fg-2">{upid}</span>, mono: true, wrap: true },
                ]}
              />
            </Card>
            {running && !desk && (
              <Button
                variant="danger-soft"
                full
                className="mt-3"
                icon={<CircleSlash size={18} aria-hidden />}
                onClick={() => setConfirmStop(true)}
              >
                Stop task
              </Button>
            )}
          </div>
          <div className="min-w-0 desk:px-gutter desk:pt-3">
            <LogViewer log={log} running={running} />
          </div>
        </div>
      )}
      <ConfirmSheet
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        onConfirm={() =>
          runTask(`Stop requested: ${info.title}`, () => pve.del<null>(pvePath("nodes", parsed.node, "tasks", upid)))
        }
        title="Stop this task?"
        subject={info.title}
        subjectDetail={[info.guestLabel, `on ${parsed.node}`].filter(Boolean).join(" ")}
        message="The task is aborted where it is. What it was doing stays unfinished: a backup is discarded, a restore or migration can leave the guest locked."
        confirmLabel="Stop task"
        blocked={mutationBlock(me)}
      />
    </Page>
  );
}
