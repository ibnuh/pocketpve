import { ApiError, MAY_STILL_RUN, errorMessage, noAnswer, pve, pvePath } from "./api.ts";
import { getHostId } from "./host.ts";
import { parseCopyProgress, parseDownloadProgress } from "./download-progress.ts";
import { pageVisible } from "./page-visible.ts";
import { forgetPowerTasks, notePowerTask, withPowerTasks } from "./power-state.ts";
import type { ClusterResource, TaskLogLine, TaskStatus } from "./pve-types.ts";
import { qk, queryClient } from "./queries.ts";
import { createStore, useStore } from "./store.ts";
import { toast } from "./toast.ts";

/** UPID:node:pid:pstart:starttime:type:id:user: (pid/pstart/starttime are hex). */
export interface ParsedUpid {
  node: string;
  pid: number;
  pstart: number;
  /** Epoch seconds */
  starttime: number;
  type: string;
  id: string;
  user: string;
}

export function parseUpid(upid: string): ParsedUpid | undefined {
  const p = upid.split(":");
  if (p[0] !== "UPID" || p.length < 8) return undefined;
  const [, node, pid, pstart, starttime, type, id] = p;
  if (!node || !type) return undefined;
  return {
    node,
    pid: Number.parseInt(pid ?? "", 16) || 0,
    pstart: Number.parseInt(pstart ?? "", 16) || 0,
    starttime: Number.parseInt(starttime ?? "", 16) || 0,
    type,
    id: id ?? "",
    // user@realm, or user@realm!token: token ids contain no colon
    user: p.slice(7).join(":").replace(/:$/, ""),
  };
}

export function isUpid(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("UPID:") && parseUpid(v) !== undefined;
}

/** Human names for common PVE task types (fallback: the raw type). */
const TASK_NAMES: Record<string, string> = {
  qmstart: "Start VM",
  qmstop: "Stop VM",
  qmshutdown: "Shutdown VM",
  qmreboot: "Reboot VM",
  qmreset: "Reset VM",
  qmsuspend: "Suspend VM",
  qmresume: "Resume VM",
  qmsnapshot: "Snapshot VM",
  qmrollback: "Rollback VM",
  qmdelsnapshot: "Delete VM snapshot",
  qmclone: "Clone VM",
  qmmigrate: "Migrate VM",
  qmdestroy: "Destroy VM",
  qmcreate: "Create VM",
  qmrestore: "Restore VM",
  qmconfig: "Configure VM",
  vzstart: "Start CT",
  vzstop: "Stop CT",
  vzshutdown: "Shutdown CT",
  vzreboot: "Reboot CT",
  vzsuspend: "Suspend CT",
  vzresume: "Resume CT",
  vzsnapshot: "Snapshot CT",
  vzrollback: "Rollback CT",
  vzdelsnapshot: "Delete CT snapshot",
  vzclone: "Clone CT",
  vzdestroy: "Destroy CT",
  vzcreate: "Create CT",
  vzrestore: "Restore CT",
  vzdump: "Backup",
  vncproxy: "Console",
  vncshell: "Shell",
  spiceproxy: "SPICE console",
  startall: "Start all guests",
  stopall: "Stop all guests",
  aptupdate: "Update package database",
  srvstart: "Start service",
  srvstop: "Stop service",
  srvrestart: "Restart service",
  srvreload: "Reload service",
  imgdel: "Erase data",
  imgcopy: "Copy data",
  download: "Download",
  ociregistrypull: "Pull OCI image",
  "garbage-collection": "Garbage collection",
  prune: "Prune backups",
  resize: "Resize disk",
  move_volume: "Move volume",
  qmmove: "Move disk",
};

/** "Shutdown CT 104" from a task type and id. */
export function describeTask(type: string | undefined, id?: string | null): string {
  if (!type) return "Task";
  const name = TASK_NAMES[type] ?? type;
  return id ? `${name} ${id}` : name;
}

export interface TrackedTask {
  upid: string;
  label: string;
  state: "running" | "ok" | "error";
  /** PVE exit status text when finished ("OK" or the error). */
  exit?: string;
  startedAt: number;
  /** 0-100 while a download runs, read from the wget lines in the task log. */
  progress?: number;
}

const store = createStore<TrackedTask[]>([]);
const POLL = 1000;
const OK_LINGER = 4000;

function patch(upid: string, change: Partial<TrackedTask>): void {
  store.set((list) => list.map((t) => (t.upid === upid ? { ...t, ...change } : t)));
}

export function dismissTask(upid: string): void {
  store.set((list) => list.filter((t) => t.upid !== upid));
}

/** Stops following every task (their polls end on the next tick): used on a host switch. */
export function clearTrackedTasks(): void {
  store.set([]);
  forgetPowerTasks();
}

/** How to read the progress out of a task's log, and how far each log has been read. */
const PROGRESS_PARSERS: Record<string, (lines: string[]) => number | undefined> = { download: parseDownloadProgress, qmmove: parseCopyProgress };
const logRead = new Map<string, number>();

/** Reads the new log lines of a task and updates its percentage. Best effort. */
async function readProgress(upid: string, node: string): Promise<void> {
  const start = logRead.get(upid) ?? 0;
  try {
    const rows = await pve.get<TaskLogLine[]>(pvePath("nodes", node, "tasks", upid, "log"), { start, limit: 500 });
    if (rows.length === 0) return;
    logRead.set(upid, Math.max(start, ...rows.map((r) => Number(r.n) || 0)));
    const pct = PROGRESS_PARSERS[parseUpid(upid)?.type ?? ""]?.(rows.map((r) => String(r.t ?? "")));
    if (pct !== undefined) patch(upid, { progress: pct });
  } catch {
    // the status poll reports real trouble
  }
}

async function poll(upid: string, node: string, failures = 0): Promise<void> {
  await pageVisible();
  // Asked after the wait: a lock or sign-out meanwhile drops the followed tasks.
  if (!store.get().some((t) => t.upid === upid && t.state === "running")) return;
  let delay = POLL;
  try {
    const s = await pve.get<TaskStatus>(pvePath("nodes", node, "tasks", upid, "status"));
    if (s.status === "stopped") {
      logRead.delete(upid);
      const exit = s.exitstatus ?? "unknown";
      const good = exit === "OK" || /^WARNINGS/i.test(exit);
      patch(upid, { state: good ? "ok" : "error", exit });
      const { type = "", id = "" } = parseUpid(upid) ?? {};
      // Before the poll knows: the lists follow the pill at once.
      if (good && notePowerTask(type, id)) queryClient.setQueryData<ClusterResource[]>(qk.resources, (rows) => rows && withPowerTasks(rows));
      // Everything PVE may have changed: guest state, task lists, snapshots...
      void queryClient.invalidateQueries({ queryKey: ["pve"] });
      if (good) setTimeout(() => dismissTask(upid), OK_LINGER);
      return;
    }
    failures = 0;
    if (Object.hasOwn(PROGRESS_PARSERS, parseUpid(upid)?.type ?? "")) await readProgress(upid, node);
  } catch (e) {
    // A refusal (task unknown, session gone) will not change by asking again: stop.
    if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
      patch(upid, { state: "error", exit: `Status unavailable: ${errorMessage(e)}` });
      return;
    }
    // Transient network trouble: keep the pill and back off (max 10 s).
    failures++;
    delay = Math.min(10_000, POLL * 2 ** Math.min(failures, 4));
  }
  setTimeout(() => void poll(upid, node, failures), delay);
}

/** Follow a PVE task until it stops. Shows the progress pill above the bottom nav and
 *  refreshes PVE queries when it finishes. Safe to call twice with the same UPID. */
export function trackTask(upid: string, label?: string): void {
  const parsed = parseUpid(upid);
  if (!parsed) return;
  if (store.get().some((t) => t.upid === upid)) return;
  const item: TrackedTask = {
    upid,
    label: label ?? describeTask(parsed.type, parsed.id),
    state: "running",
    startedAt: Date.now(),
  };
  // Keep at most five pills, dropping finished ones first: evicting a running task would
  // stop its poll, and with it the refresh when it ends.
  store.set((list) => {
    const next = [...list, item];
    while (next.length > 5) {
      const i = next.findIndex((t) => t.state !== "running");
      if (i < 0) break;
      next.splice(i, 1);
    }
    return next;
  });
  // The task list should show it right away too.
  void queryClient.invalidateQueries({ queryKey: ["pve", "cluster", "tasks"] });
  setTimeout(() => void poll(upid, parsed.node), 400);
}

/** Run a mutation and follow it: THE way to fire any PVE action.
 *
 *    await runTask("Shutdown web-01", () => pve.post(pvePath("nodes", node, "lxc", vmid, "status", "shutdown")));
 *
 *  - result is a UPID  -> tracked in the task pill, resolves with the UPID
 *  - result is not one -> success toast with the label, PVE queries invalidated
 *  - it throws         -> error toast with the server's message, resolves undefined
 *    (pass `rethrow: true` to handle the error yourself, e.g. to show field errors) */
export async function runTask<T>(
  label: string,
  action: () => Promise<T>,
  opts: { rethrow?: boolean } = {},
): Promise<T | undefined> {
  const host = getHostId();
  try {
    const result = await action();
    // A task started on a host the device has since switched away from cannot be followed here.
    if (isUpid(result)) {
      if (getHostId() === host) trackTask(result, label);
    }
    else {
      toast(label, { tone: "ok" });
      void queryClient.invalidateQueries({ queryKey: ["pve"] });
    }
    return result;
  } catch (e) {
    const unanswered = noAnswer(e);
    if (unanswered) {
      (e as ApiError).mayHaveRun = true;
      // It may have started: show what there is to see.
      void queryClient.invalidateQueries({ queryKey: ["pve"] });
    }
    if (opts.rethrow) throw e;
    if (unanswered) {
      const openTasks = () => void import("../router.tsx").then(({ router }) => router.navigate("/tasks"));
      toast(`No answer: ${label}`, { tone: "error", detail: MAY_STILL_RUN, durationMs: 12_000, action: { label: "Tasks", onClick: openTasks } });
    } else toast(`${label} failed`, { tone: "error", detail: errorMessage(e) });
    return undefined;
  }
}

export const useTrackedTasks = (): TrackedTask[] => useStore(store);

/** This guest is being started from here: its Start button waits. */
export const useStarting = (vmid: number): boolean =>
  useTrackedTasks().some((t) => {
    const { type, id } = (t.state === "running" && parseUpid(t.upid)) || {};
    return (type === "qmstart" || type === "vzstart") && id === String(vmid);
  });
