import { ChevronRight, CircleAlert, CircleCheck, CloudOff, LoaderCircle, WifiOff, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { cx } from "../lib/cx.ts";
import { useLasting, useOnline } from "../lib/hooks.ts";
import { useDesk } from "../lib/media.ts";
import { explainError } from "../lib/api.ts";
import { blocksShown } from "../lib/host-down.ts";
import { currentHost, useHostId } from "../lib/host.ts";
import { useOverview } from "../lib/overview.ts";
import { SLOW_POLL_MS, qk, useResources, useSession, useShellPoll } from "../lib/queries.ts";
import { useStore } from "../lib/store.ts";
import { dismissTask, useTrackedTasks } from "../lib/tasks.ts";
import type { TrackedTask } from "../lib/tasks.ts";
import { useBarInset } from "./console/bar-inset.ts";
import { useVisualViewport } from "./console/useVisualViewport.ts";
import type { VisibleArea } from "./console/useVisualViewport.ts";
import { Freshness, Meta, Toaster } from "./ui/index.ts";

function TaskPill({ task }: { task: TrackedTask }) {
  const running = task.state === "running";
  const failed = task.state === "error";
  return (
    <div
      className={cx(
        "pointer-events-auto relative flex w-full max-w-[420px] animate-pop-in items-stretch overflow-hidden rounded-card border bg-surface-2 shadow-pop",
        failed ? "border-err/50" : task.state === "ok" ? "border-ok/40" : "border-line-strong",
      )}
    >
      <Link
        to={`/tasks/${encodeURIComponent(task.upid)}`}
        className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 py-2 pl-3 pr-1"
        aria-label={`${task.label}: ${running ? "running" : failed ? `failed, ${task.exit ?? ""}` : "done"}. Open task`}
      >
        {running ? (
          <LoaderCircle size={18} className="shrink-0 animate-spin text-accent" aria-hidden />
        ) : failed ? (
          <CircleAlert size={18} className="shrink-0 text-err" aria-hidden />
        ) : (
          <CircleCheck size={18} className="shrink-0 text-ok" aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium leading-snug">{task.label}</span>
          <span className={cx("block truncate text-xs leading-snug", failed ? "text-err" : "text-fg-2")}>
            {running ? (task.progress !== undefined ? <span className="num">{task.progress}%</span> : "Running…") : failed ? (task.exit ?? "Failed") : "Done"}
          </span>
        </span>
        <ChevronRight size={16} className="shrink-0 text-fg-3" aria-hidden />
      </Link>
      {!running && (
        <button
          type="button"
          aria-label={`Dismiss ${task.label}`}
          onClick={() => dismissTask(task.upid)}
          className="flex w-11 shrink-0 items-center justify-center border-l border-line text-fg-3 active:bg-surface-3"
        >
          <X size={16} />
        </button>
      )}
      {running && (
        <span className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-track" aria-hidden>
          {task.progress !== undefined ? (
            <span className="block h-full rounded-full bg-accent" style={{ width: `${task.progress}%` }} />
          ) : (
            <span className="block h-full w-2/5 animate-indeterminate rounded-full bg-accent" />
          )}
        </span>
      )}
    </div>
  );
}

/** Maximum task pills stacked in the dock before collapsing the rest into MorePill. */
const MAX_PILLS_MOBILE = 2;
const MAX_PILLS_DESK = 4;

/** The pills to draw: failures first claim a place, then the newest; order is kept. */
function visiblePills(tasks: TrackedTask[], max: number): TrackedTask[] {
  if (tasks.length <= max) return tasks;
  const rank = (t: TrackedTask) => (t.state === "error" ? 1 : 0);
  const keep = new Set([...tasks].reverse().sort((a, b) => rank(b) - rank(a)).slice(0, max));
  return tasks.filter((t) => keep.has(t));
}

/** Stands for the pills that did not fit; the Tasks page has them all. */
function MorePill({ hidden }: { hidden: TrackedTask[] }) {
  const failed = hidden.filter((t) => t.state === "error").length;
  return (
    <Link
      to="/tasks"
      className="pointer-events-auto relative flex min-h-9 w-full max-w-[420px] items-center justify-center rounded-card border border-line-strong bg-surface-2 px-3 text-13 font-medium text-fg-2 shadow-pop before:absolute before:inset-x-0 before:-inset-y-1"
    >
      <span className="num">
        {hidden.length} more {hidden.length === 1 ? "task" : "tasks"}
        {failed > 0 && <span className="text-err">, {failed} failed</span>}
      </span>
    </Link>
  );
}

/** What to say aloud of the tasks that finished since `seen` was last filled in: the pill that
 *  shows it is not read, and a successful one is gone again after a few seconds. */
export function finishedSince(seen: Map<string, TrackedTask["state"]>, tasks: TrackedTask[]): string {
  const said = tasks
    .filter((t) => t.state !== "running" && seen.get(t.upid) === "running")
    .map((t) => `${t.label}: ${t.state === "ok" ? "done" : `failed, ${t.exit ?? "unknown"}`}`);
  seen.clear();
  for (const t of tasks) seen.set(t.upid, t.state);
  return said.join(". ");
}

function TaskAnnouncer({ tasks }: { tasks: TrackedTask[] }) {
  const seen = useRef(new Map<string, TrackedTask["state"]>());
  const [said, setSaid] = useState("");
  useEffect(() => {
    const next = finishedSince(seen.current, tasks);
    if (next) setSaid(next);
  }, [tasks]);
  return (
    <div role="status" className="sr-only">
      {said}
    </div>
  );
}

/** A failure shorter than this is not worth a word: the next try is under way. */
const UNREACHABLE_AFTER_MS = 2500;

const loaded = () => true;

/** How old what is on screen is. Apart, like the button: what moves with every poll is followed
 *  only while there is something to say. */
function LastAnswer() {
  const res = useResources(loaded, { interval: false });
  const overview = useOverview({ enabled: false, select: loaded });
  const updatedAt = res.dataUpdatedAt || overview.dataUpdatedAt;
  return updatedAt ? <Freshness updatedAt={updatedAt} afterMs={0} className="text-fg-2" /> : "No data yet";
}

function RetryNow() {
  const res = useResources(loaded, { interval: false });
  return (
    <button
      type="button"
      onClick={() => void res.refetch()}
      disabled={res.isFetching}
      className="relative h-9 shrink-0 rounded-control px-3 before:absolute before:inset-x-0 before:-inset-y-1 text-13 font-medium text-accent active:bg-surface-3 disabled:opacity-50"
    >
      {res.isFetching ? "Retrying…" : "Retry"}
    </button>
  );
}

/** Says who does not answer. Data on screen stays; this says how old it is. */
function ConnectionPill() {
  const online = useOnline();
  // Screens with live figures from the resources poll them every POLL_MS; elsewhere (Tasks,
  // Storage, all-hosts Home, Settings) the pill checks the server every SLOW_POLL_MS on its own.
  // Every change of these goes with a change of whether it fails: an answer that follows an
  // answer is none.
  const res = useResources(loaded, { interval: false, notifyOnChangeProps: ["data", "error", "failureCount", "errorUpdatedAt"] });
  useShellPoll(qk.resources, SLOW_POLL_MS);
  // Whatever the all-hosts Home last fetched; never fetched from here.
  const seen = useOverview({ enabled: false, select: loaded }).data;
  const me = useSession();
  const id = useHostId();
  const blockShown = useStore(blocksShown) > 0;
  // A query without data forgets its error each time it asks again, so the last one is kept.
  const last = useRef<unknown>(null);
  const error = res.error ?? res.failureReason;
  if (error) last.current = error;
  const failing = res.errorUpdatedAt > res.dataUpdatedAt || (res.failureCount > 0 && res.isFetching);
  const why = failing && last.current ? explainError(last.current) : undefined;
  // With no data at all the page itself shows an ErrorState; do not say it twice.
  const hasData = !!res.data || !!seen;
  const show = !online || (failing && hasData && !(why?.silent === "proxmox" && blockShown));
  if (!useLasting(show, UNREACHABLE_AFTER_MS)) return null;

  const title = !online
    ? "You are offline"
    : why?.silent === "server"
      ? "Cannot reach PocketPVE"
      : why?.silent
        ? `${(me && currentHost(me, id)?.name) || "Proxmox"} is not answering`
        : "Could not update";
  return (
    <div
      className="pointer-events-auto flex w-full max-w-[420px] items-center gap-2.5 rounded-card border border-warn/40 bg-surface-2 py-1.5 pl-3 pr-1.5 shadow-pop"
    >
      {online ? (
        <CloudOff size={18} className="shrink-0 text-warn" aria-hidden />
      ) : (
        <WifiOff size={18} className="shrink-0 text-warn" aria-hidden />
      )}
      <span className="min-w-0 flex-1">
        {/* Only the title is live: the age under it ticks, and would be read out each time. */}
        <span role="status" className="block">
          <span className="block truncate text-sm font-medium leading-snug">{title}</span>
        </span>
        <span className="block truncate text-xs leading-snug text-fg-2">
          {online && why && !why.silent ? (
            why.text
          ) : (
            <Meta
              items={[
                <LastAnswer />,
                online && why?.silent === "server" && "Check Wi-Fi or VPN",
              ]}
            />
          )}
        </span>
      </span>
      <RetryNow />
    </div>
  );
}

/** The dock layers' bottom edge: 8px above whatever they float over — the nav's visual
 *  top edge (its height plus the 1px border, then the safe area) or, on a console screen,
 *  the frame's key bar, which carries its own safe area, or the guest table's bulk bar, and
 *  above the on-screen keyboard: it covers the nav and the safe area, but not the key bar,
 *  which sits on top of it already. Wide screens have a left rail instead of the bottom
 *  nav, so there only the safe area and 1rem matter. */
function dockBottom(nav: boolean, bar: number, area: VisibleArea): string {
  const kb = Math.max(0, window.innerHeight - area.top - area.height);
  if (bar > 0) return `calc(${(kb + bar).toFixed(2)}px + 8px)`;
  if (kb > 0) return `calc(${kb}px + 8px)`;
  if (!nav) return "calc(var(--sab) + 8px)"; // a console still connecting: no key bar yet
  if (window.innerWidth >= 900) return "calc(var(--sab) + 1rem)"; // the `wide` breakpoint
  return "calc(var(--spacing-nav-outer) + var(--sab) + 8px)";
}

/** Clears the side rail (BottomNav), which grows by the left safe area. */
const RAIL = "wide:left-[calc(var(--rail)+var(--sal))]";

/** Floating stack above the bottom nav: connection state, tracked tasks, toasts.
 *  Non-blocking: only the pills themselves take pointer events. The toasts sit in their
 *  own layer above modal sheets (z-50), so a toast fired while one is open stays visible;
 *  the pills stay under it, dimmed with the page behind. */
export function Dock({ nav }: { nav: boolean }) {
  const tasks = useTrackedTasks();
  const desk = useDesk();
  const pills = visiblePills(tasks, desk ? MAX_PILLS_DESK : MAX_PILLS_MOBILE);
  const bar = useBarInset();
  const area = useVisualViewport();
  const bottom = dockBottom(nav, bar, area);
  // How tall the toast stack is: the pill layer sits on top of it with the same 8px gap
  // the single column gave them (an empty stack keeps its gap too).
  const toastLayer = useRef<HTMLDivElement>(null);
  const [toastH, setToastH] = useState(0);
  useEffect(() => {
    const el = toastLayer.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setToastH(el.getBoundingClientRect().height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <>
      <div
        className={cx("pointer-events-none fixed inset-x-page z-40 flex flex-col items-center gap-2 px-3", nav && RAIL)}
        style={{ bottom: `calc(${bottom} + ${toastH}px + 8px)` }}
      >
        <ConnectionPill />
        {pills.length < tasks.length && <MorePill hidden={tasks.filter((t) => !pills.includes(t))} />}
        {pills.map((t) => (
          <TaskPill key={t.upid} task={t} />
        ))}
      </div>
      {/* Outside #root: an open sheet makes the app behind it inert (BottomSheet). */}
      {createPortal(
        <div
          ref={toastLayer}
          className={cx("pointer-events-none fixed inset-x-page z-[55] flex flex-col items-center px-3", nav && RAIL)}
          style={{ bottom }}
        >
          <Toaster />
          <TaskAnnouncer tasks={tasks} />
        </div>,
        document.body,
      )}
    </>
  );
}
