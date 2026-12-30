import { History, ListChecks, SquareTerminal, X } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useSearchParams } from "react-router";
import { TaskRow } from "../components/tasks/TaskRow.tsx";
import { TaskTable } from "../components/tasks/TaskTable.tsx";
import { Button, Card, Chip, EmptyState, ErrorState, Freshness, Gap, IconButton, Page, SkeletonRows } from "../components/ui/index.ts";
import { errorMessage } from "../lib/api.ts";
import { dayLabel } from "../lib/activity.ts";
import { useNow, useSetParam } from "../lib/hooks.ts";
import { useDesk } from "../lib/media.ts";
import type { PveTask } from "../lib/pve-types.ts";
import type { PageReads } from "../lib/ahead.ts";
import { isConsoleTask, isRunningTask, selectGuests, selectedNodeName, useNodeName, useResources, useSession } from "../lib/queries.ts";
import { taskInfo } from "../lib/task-names.ts";
import { taskListReads, useTaskHistory } from "../lib/task-queries.ts";
import type { TaskFilter, TaskHistoryParams } from "../lib/task-queries.ts";

const FILTERS: { value: TaskFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "errors", label: "Errors" },
];
const isFilter = (v: string | null): v is TaskFilter => FILTERS.some((f) => f.value === v);

/** Stop paging automatically after this many rows when console sessions hide everything. */
const AUTO_LOAD_ROWS = 400;
const MIN_VISIBLE = 12;
/** More rows than the first screen of a tall window holds. */
const EAGER_ROWS = 30;

function GroupHeader({ children, count, live }: { children: string; count?: number; live?: boolean }) {
  return (
    <h2 className="flex items-center gap-2 px-gutter pb-1.5 pt-4 text-13 font-semibold text-fg-2">
      {live && (
        <span className="size-2 rounded-full bg-accent" aria-hidden />
      )}
      <span>{children}</span>
      {count !== undefined && <span className="num font-medium text-fg-3">{count}</span>}
    </h2>
  );
}

const LIST_CARD = "rounded-none border-x-0 sm:mx-gutter sm:rounded-card sm:border-x";

/** The part of the address the server filters on. */
function historyParams(params: URLSearchParams): TaskHistoryParams {
  const filter = params.get("f");
  const vmid = params.get("vmid");
  return {
    filter: isFilter(filter) ? filter : "all",
    vmid: vmid && /^\d{1,9}$/.test(vmid) ? Number(vmid) : undefined,
    typefilter: params.get("type") ?? undefined,
  };
}

export const reads: PageReads = ({ search }) => {
  const node = selectedNodeName();
  return node ? taskListReads(node, historyParams(search)) : [];
};

export default function TaskList() {
  const node = useNodeName();
  const ownUser = useSession()?.pve.tokenId;
  // For guest names only: the shell's poll keeps them recent.
  const guests = useResources(selectGuests, { interval: false }).data;
  const [params, setParams] = useSearchParams();

  const { filter, vmid, typefilter } = historyParams(params);
  const showConsoles = params.get("consoles") === "1";

  const setParam = useSetParam();
  const desk = useDesk();

  const history = useTaskHistory(node, { filter, vmid, typefilter });
  const all = history.tasks;

  const { running, days, hiddenConsoles, visible } = useMemo(() => {
    const running: PveTask[] = [];
    const days: { key: string; first: number | undefined; tasks: PveTask[] }[] = [];
    let hiddenConsoles = 0;
    let visible = 0;
    for (const t of all ?? []) {
      if (!showConsoles && isConsoleTask(t)) {
        hiddenConsoles++;
        continue;
      }
      const isRunning = isRunningTask(t);
      // "active" also lists tasks that finished a moment ago: the chip means running.
      if (filter === "running" && !isRunning) continue;
      // PVE's errors=1 means "status is not OK", which includes RUNNING rows.
      if (filter === "errors" && isRunning) continue;
      visible++;
      if (isRunning) {
        running.push(t);
        continue;
      }
      const key = new Date((t.starttime ?? 0) * 1000).toDateString();
      const last = days[days.length - 1];
      if (last && last.key === key) last.tasks.push(t);
      else days.push({ key, first: t.starttime, tasks: [t] });
    }
    return { running, days, hiddenConsoles, visible };
  }, [all, showConsoles, filter]);

  // Tick every second only while something runs (elapsed time); otherwise once a minute
  // is enough for the "Today / Yesterday" labels.
  const nowMs = useNow(running.length > 0 ? 1000 : 60_000);
  const now = Math.floor(nowMs / 1000);

  // Hiding console sessions is client-side: a page can consist of nothing else. Keep
  // paging (bounded) until there is something to show.
  const { hasMore, loadMore, loadingMore, loaded, loadMoreError } = history;
  useEffect(() => {
    if (all && hasMore && !loadingMore && !loadMoreError && visible < MIN_VISIBLE && loaded < AUTO_LOAD_ROWS && filter !== "running")
      loadMore();
  }, [all, hasMore, loadingMore, loadMoreError, visible, loaded, loadMore, filter]);

  const eager = new Set([...running, ...days.flatMap((d) => d.tasks)].slice(0, EAGER_ROWS));
  const guestOfFilter = vmid !== undefined ? guests?.find((g) => g.vmid === vmid) : undefined;
  const filtered = filter !== "all" || vmid !== undefined || !!typefilter;
  const clear = () => setParams(showConsoles ? { consoles: "1" } : {}, { replace: true, preventScrollReset: true });

  const dayOf = (t: PveTask) => (t.starttime ? dayLabel(t.starttime * 1000, nowMs) : "Unknown date");
  const table = (tasks: PveTask[] | undefined) => (
    <div className="px-gutter pt-3">
      <TaskTable tasks={tasks} guests={guests} now={now} ownUser={ownUser} group={(t) => (isRunningTask(t) ? "Running" : dayOf(t))} />
    </div>
  );

  return (
    <Page
      title="Tasks"
      subtitle={
        all ? (
          <>
            {running.length > 0 && <span className="num">{running.length} running<Gap /></span>}
            <Freshness updatedAt={history.dataUpdatedAt} stale={history.isError} />
          </>
        ) : undefined
      }
      flush
      desk
      actions={
        desk ? (
          <Button size="sm" icon={<History size={16} aria-hidden />} to="/activity">
            Activity log
          </Button>
        ) : (
          <IconButton label="Activity log" icon={<History size={20} aria-hidden />} to="/activity" />
        )
      }
      toolbar={
        <div className="no-scrollbar -mt-0.5 flex items-center gap-2 overflow-x-auto px-gutter pb-2 pt-1">
          {FILTERS.map((f) => {
            const counted = f.value === "running" && filter !== "errors";
            return (
              <Chip
                key={f.value}
                selected={filter === f.value}
                count={counted && all ? running.length : undefined}
                onClick={() => setParam("f", f.value === "all" ? undefined : f.value)}
              >
                {f.label}
                {/* Room for the count, so the chips beside it stay put when it arrives. */}
                {counted && !all && (
                  <span className="num invisible" aria-hidden>
                    0
                  </span>
                )}
              </Chip>
            );
          })}
          <span className="h-5 w-px shrink-0 bg-line-strong" aria-hidden />
          <Chip
            selected={showConsoles}
            icon={<SquareTerminal size={14} aria-hidden />}
            onClick={() => setParam("consoles", showConsoles ? undefined : "1")}
          >
            {/* Short enough to fit at 360 px; the full name stays for screen readers. */}
            Console<span className="sr-only"> sessions</span>
          </Chip>
          {vmid !== undefined && (
            <Chip selected icon={<X size={14} aria-hidden />} onClick={() => setParam("vmid", undefined)}>
              {guestOfFilter?.name?.trim() || `Guest ${vmid}`}
            </Chip>
          )}
          {typefilter && (
            <Chip selected icon={<X size={14} aria-hidden />} onClick={() => setParam("type", undefined)}>
              {`Type ${typefilter}`}
            </Chip>
          )}
        </div>
      }
    >
      {!all ? (
        history.isError ? (
          <ErrorState error={history.error} onRetry={history.refetch} retrying={history.isFetching} />
        ) : desk ? (
          table(undefined)
        ) : (
          // Under a heading, as the loaded list is.
          <section>
            <GroupHeader>{"\u00a0"}</GroupHeader>
            <Card pad="none" className={LIST_CARD}>
              <SkeletonRows count={8} />
            </Card>
          </section>
        )
      ) : visible === 0 && !(hasMore && (loadingMore || loaded < AUTO_LOAD_ROWS) && filter !== "running") ? (
        <EmptyState
          icon={<ListChecks size={22} aria-hidden />}
          title={filter === "running" ? "Nothing is running" : filter === "errors" ? "No failed tasks" : "No tasks"}
          description={
            hiddenConsoles > 0
              ? `${hiddenConsoles} console ${hiddenConsoles === 1 ? "session is" : "sessions are"} hidden.`
              : filter === "running"
                ? "Tasks appear here while they run."
                : undefined
          }
          action={
            hiddenConsoles > 0 ? (
              <Button onClick={() => setParam("consoles", "1")}>Show console sessions</Button>
            ) : filtered ? (
              <Button onClick={clear}>Clear filters</Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {desk && table([...running, ...days.flatMap((d) => d.tasks)])}
          {!desk && running.length > 0 && (
            <section aria-label="Running tasks">
              <GroupHeader count={running.length} live>
                Running
              </GroupHeader>
              <Card pad="none" className={LIST_CARD}>
                {running.map((t) => (
                  <TaskRow key={t.upid} task={t} info={taskInfo(t, guests)} now={now} ownUser={ownUser} eager={eager.has(t)} />
                ))}
              </Card>
            </section>
          )}
          {!desk && days.map((day) => (
            <section key={day.key} aria-label={(day.first ? dayLabel(day.first * 1000, nowMs) : "Unknown date")}>
              <GroupHeader>{(day.first ? dayLabel(day.first * 1000, nowMs) : "Unknown date")}</GroupHeader>
              <Card pad="none" className={LIST_CARD}>
                {day.tasks.map((t) => (
                  <TaskRow key={t.upid} task={t} info={taskInfo(t, guests)} ownUser={ownUser} eager={eager.has(t)} />
                ))}
              </Card>
            </section>
          ))}
          <div className="space-y-2 px-gutter pt-4 text-center">
            {hasMore && filter !== "running" ? (
              <Button variant="secondary" full className="desk:w-auto desk:px-6" loading={loadingMore} onClick={loadMore}>
                Load older tasks
              </Button>
            ) : (
              visible > 0 && <p className="text-xs text-fg-3">End of the task history</p>
            )}
            {loadMoreError ? <p tabIndex={-1} className="select-text text-xs text-err">{errorMessage(loadMoreError)}</p> : null}
            {hiddenConsoles > 0 && (
              <p className="num text-xs text-fg-3">
                {hiddenConsoles} console {hiddenConsoles === 1 ? "session" : "sessions"} hidden
              </p>
            )}
          </div>
        </>
      )}
    </Page>
  );
}
