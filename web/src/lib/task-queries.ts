/** Queries for the Tasks screens: paged node task history, one task's status, and the
 *  incremental log tail. */
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { QueryClient, QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TASK_LINES, type LogPart } from "../../../server/src/log-read.ts";
import type { Reads } from "./ahead.ts";
import { pve, pvePath } from "./api.ts";
import { openLog } from "./log-open.ts";
import { pageVisible } from "./page-visible.ts";
import type { PveTask, TaskLogLine, TaskStatus } from "./pve-types.ts";
import { POLL_MS, isRunningTask, queryClient } from "./queries.ts";
import { parseUpid } from "./tasks.ts";
import type { ParsedUpid } from "./tasks.ts";

export const TASK_PAGE = 50;

export type TaskFilter = "all" | "running" | "errors";

export interface TaskHistoryParams {
  filter: TaskFilter;
  /** Only tasks of this guest. */
  vmid?: number | undefined;
  /** Only this task type (e.g. "vzdump"). */
  typefilter?: string | undefined;
}

function serverParams(p: TaskHistoryParams, start: number) {
  return {
    limit: TASK_PAGE,
    start,
    // "all" = running + archived; "active" = only what is running right now.
    source: p.filter === "running" ? "active" : "all",
    // PVE's "errors" means "did not end with OK": failures and warnings.
    errors: p.filter === "errors" ? 1 : undefined,
    vmid: p.vmid,
    typefilter: p.typefilter || undefined,
  };
}

const historyKey = (node: string, p: TaskHistoryParams) =>
  ["pve", "nodes", node, "tasks", "history", p.filter, p.vmid ?? null, p.typefilter ?? ""] as const;

const firstPageQuery = (node: string, params: TaskHistoryParams) => ({
  queryKey: [...historyKey(node, params), "first"],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<PveTask[]>(pvePath("nodes", node, "tasks"), serverParams(params, 0), signal),
});

/** What the Tasks screen asks for first (lib/ahead.ts). */
export const taskListReads = (node: string, params: TaskHistoryParams): Reads => [firstPageQuery(node, params)];

export interface TaskHistory {
  /** De-duplicated, newest first. Undefined until the first page arrived. */
  tasks: PveTask[] | undefined;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
  refetch: () => void;
  /** The server may have older tasks than what is loaded. */
  hasMore: boolean;
  loadMore: () => void;
  loadingMore: boolean;
  loadMoreError: unknown;
  /** Rows fetched so far (before any client-side filtering). */
  loaded: number;
}

/** Task history of one node. The first page is polled every 5 s (previous data kept);
 *  older pages are fetched on demand with `start` and never refetched. The proxy unwraps
 *  PVE's `data`, so there is no `total`: a full page means "there may be more". Offsets
 *  shift while new tasks arrive, hence the de-duplication by UPID. */
export function useTaskHistory(node: string | undefined, params: TaskHistoryParams): TaskHistory {
  const key = historyKey(node ?? "", params);

  const first = useQuery({
    ...firstPageQuery(node ?? "", params),
    enabled: !!node,
    refetchInterval: POLL_MS,
    placeholderData: keepPreviousData,
  });

  const older = useInfiniteQuery({
    queryKey: [...key, "older"],
    queryFn: ({ signal, pageParam }) =>
      pve.get<PveTask[]>(pvePath("nodes", node ?? "", "tasks"), serverParams(params, pageParam), signal),
    initialPageParam: TASK_PAGE,
    getNextPageParam: (last, _all, lastParam) => (last.length >= TASK_PAGE ? lastParam + TASK_PAGE : undefined),
    // Only ever fetched through loadMore(); a finished task's row does not change.
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

  const firstData = first.data;
  const olderPages = older.data?.pages;
  const tasks = useMemo(() => {
    if (!firstData) return undefined;
    const seen = new Set<string>();
    const out: PveTask[] = [];
    for (const page of [firstData, ...(olderPages ?? [])]) {
      for (const t of page) {
        if (seen.has(t.upid)) continue;
        seen.add(t.upid);
        out.push(t);
      }
    }
    return out.sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0));
  }, [firstData, olderPages]);

  const hasMore = olderPages ? older.hasNextPage : (firstData?.length ?? 0) >= TASK_PAGE;
  const { fetchNextPage, isFetchingNextPage, isFetching: olderFetching } = older;
  const loadMore = useCallback(() => {
    if (!olderFetching) void fetchNextPage();
  }, [fetchNextPage, olderFetching]);

  return {
    tasks,
    error: first.error,
    isError: first.isError,
    isFetching: first.isFetching,
    dataUpdatedAt: first.dataUpdatedAt,
    refetch: () => void first.refetch(),
    hasMore,
    loadMore,
    loadingMore: isFetchingNextPage || (olderFetching && !olderPages),
    loadMoreError: older.error,
    loaded: (firstData?.length ?? 0) + (olderPages?.reduce((n, p) => n + p.length, 0) ?? 0),
  };
}

/** The row of a task in any list that is loaded: what a tap on it already showed. */
export function listedTask(upid: string, client: QueryClient = queryClient): PveTask | undefined {
  let found: PveTask | undefined;
  for (const { queryKey, state } of client.getQueryCache().getAll()) {
    if (queryKey[0] !== "pve" || !queryKey.includes("tasks")) continue;
    const data = state.data as PveTask[] | { pages?: PveTask[][] } | undefined;
    const row = (Array.isArray(data) ? data : data?.pages?.flat())?.find((t) => t.upid === upid);
    // Lists are not equally recent: one that saw the task end is right.
    if (row && (!found || isRunningTask(found))) found = row;
  }
  return found;
}

const taskStatusQuery = (upid: string, node: string) => ({
  queryKey: ["pve", "nodes", node, "tasks", upid, "status"],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<TaskStatus>(pvePath("nodes", node, "tasks", upid, "status"), undefined, signal),
});

/** What a task's screen asks for first (lib/ahead.ts). */
export function taskReads(upid: string): Reads {
  const parsed = parseUpid(upid);
  return parsed ? [taskStatusQuery(upid, parsed.node)] : [];
}

/** Status of one task; polled every second while it runs, never again once stopped. Until the
 *  first answer, what the task lists say. */
export function useTaskStatus(upid: string, parsed: ParsedUpid | undefined): UseQueryResult<TaskStatus> {
  return useQuery({
    ...taskStatusQuery(upid, parsed?.node ?? ""),
    enabled: !!parsed,
    placeholderData: () => {
      const row = listedTask(upid);
      if (!row) return undefined;
      const { status: exitstatus, ...task } = row;
      if (isRunningTask(row)) return { ...task, status: "running" as const };
      return { ...task, status: "stopped" as const, ...(exitstatus !== undefined ? { exitstatus } : {}) };
    },
    // Stop when the task has stopped, or when it was never found (unknown UPID). A failed
    // poll of a task we were following must not freeze the header on "running".
    refetchInterval: (q) => (q.state.data?.status === "stopped" || (!q.state.data && q.state.status === "error") ? false : 1000),
    staleTime: 0,
  });
}

/** The status endpoint has no end time. The task list has: ask it for exactly this task
 *  (same second, same type) once the task has stopped. */
export function useTaskEndTime(upid: string, parsed: ParsedUpid | undefined, stopped: boolean): number | undefined {
  const q = useQuery({
    queryKey: ["pve", "nodes", parsed?.node ?? "", "tasks", upid, "endtime"],
    queryFn: async ({ signal }) => {
      const list = await pve.get<PveTask[]>(
        pvePath("nodes", parsed?.node ?? "", "tasks"),
        { source: "all", since: parsed?.starttime, until: parsed?.starttime, typefilter: parsed?.type, limit: 200 },
        signal,
      );
      return list.find((t) => t.upid === upid)?.endtime ?? null;
    },
    enabled: !!parsed && stopped,
    initialData: () => listedTask(upid)?.endtime,
    staleTime: Number.POSITIVE_INFINITY,
    // The archive entry appears a moment after the task stops.
    refetchInterval: (query) => (query.state.data === null && query.state.dataUpdateCount < 4 ? 1500 : false),
  });
  return q.data ?? undefined;
}

/** Lines requested per call while tailing a running task. */
export const LOG_TAIL_LIMIT = 500;
/** Lines loaded without asking; beyond this the viewer offers "Load more". */
export const LOG_AUTO_CAP = TASK_LINES;
const TAIL_MS = 1000;

export interface TaskLog {
  /** Log text by line; index 0 is line 1. Mutated in place: use `count` and `gap` as the change signal. */
  lines: readonly (string | undefined)[];
  count: number;
  /** Lines still on their way (undefined in `lines`) while those on screen are there; `to` is exclusive. */
  gap: { from: number; to: number } | undefined;
  /** First request still in flight. */
  loading: boolean;
  /** Following a running task. */
  tailing: boolean;
  /** The automatic cap was hit and more lines exist on the server. */
  capped: boolean;
  loadMore: () => void;
  error: unknown;
  retry: () => void;
}

/** Append rows from `log?start=N` to `lines`. PVE numbers lines from 1 (`n`), and
 *  `start` is the number of lines to skip. Rows that are already present (overlap) are
 *  ignored, gaps are filled with empty lines. Returns how many lines were added. */
export function appendLogRows(lines: (string | undefined)[], rows: readonly TaskLogLine[]): number {
  let added = 0;
  for (const row of rows) {
    const n = Number(row.n);
    if (!Number.isFinite(n) || n < 1) continue;
    if (n <= lines.length) continue;
    while (lines.length < n - 1) {
      lines.push("");
      added++;
    }
    lines.push(typeof row.t === "string" ? row.t : String(row.t ?? ""));
    added++;
  }
  return added;
}

/** Puts a part where it belongs in `lines`, which may leave a gap before it or make the one there is
 *  smaller. Answers the gap that is left. */
export function placePart(lines: (string | undefined)[], gap: TaskLog["gap"], { from, lines: part }: LogPart): TaskLog["gap"] {
  const end = from + part.length;
  const before = lines.length;
  while (lines.length < from) lines.push(undefined);
  part.forEach((t, i) => (lines[from + i] = t));
  if (!gap) return from > before ? { from: before, to: from } : undefined;
  const left = from <= gap.from ? { from: Math.max(gap.from, end), to: gap.to } : end >= gap.to ? { from: gap.from, to: Math.min(gap.to, from) } : gap;
  return left.from < left.to ? left : undefined;
}

/** Incremental task log.
 *  - running: asks only for the lines after the last one it has, every second;
 *  - when the task stops: one more pass so the final "TASK OK/ERROR" lines are not lost;
 *  - what is there already comes in one answer of the server (lib/log-open.ts), what goes on
 *    screen first at its front: the start of the log, or its newest lines while the task runs;
 *  - LOG_AUTO_CAP lines at most, then on demand.
 *  `enabled` should be false until the status call has confirmed the task exists (for an
 *  unknown UPID the log endpoint answers 200 with a fake "unable to open file" line). */
export function useTaskLog(upid: string, parsed: ParsedUpid | undefined, running: boolean, enabled: boolean): TaskLog {
  const linesRef = useRef<(string | undefined)[]>([]);
  /** Kept when a read fails, like the lines: the next one asks for what is missing. */
  const gapRef = useRef<TaskLog["gap"]>(undefined);
  const [count, setCount] = useState(0);
  const [gap, setGap] = useState<TaskLog["gap"]>(undefined);
  const [loading, setLoading] = useState(true);
  const [tailing, setTailing] = useState(false);
  const [capped, setCapped] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [run, setRun] = useState(0);
  const runningRef = useRef(running);
  runningRef.current = running;
  const capRef = useRef(LOG_AUTO_CAP);
  const node = parsed?.node;

  // A different task: start from scratch.
  const keyRef = useRef("");
  const taskKey = `${node ?? ""}|${upid}`;
  if (keyRef.current !== taskKey) {
    keyRef.current = taskKey;
    linesRef.current = [];
    gapRef.current = undefined;
    capRef.current = LOG_AUTO_CAP;
  }

  useEffect(() => {
    if (!node || !enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lines = linesRef.current;
    setCount(lines.length);
    setGap(gapRef.current);
    setError(undefined);
    setCapped(false);
    setLoading(lines.length === 0);

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });

    void (async () => {
      let sawRunning = false;
      let finalPass = false;
      let failures = 0;
      // A whole log may be waiting, of a running task too.
      let behind: boolean = true;
      while (!abort.signal.aborted) {
        await pageVisible();
        if (abort.signal.aborted) return;
        const isRunning = runningRef.current;
        if (isRunning) sawRunning = true;
        const path = pvePath("nodes", node, "tasks", upid, "log");
        let got = false;
        let more: boolean;
        try {
          if (isRunning && !behind) {
            const rows = await pve.get<TaskLogLine[]>(path, { start: lines.length, limit: LOG_TAIL_LIMIT }, abort.signal);
            if (abort.signal.aborted) return;
            appendLogRows(lines, Array.isArray(rows) ? rows : []);
            more = Array.isArray(rows) && rows.length >= LOG_TAIL_LIMIT;
          } else {
            const hole = gapRef.current;
            const what = hole ? { ...hole, newest: true } : { from: lines.length, newest: isRunning && lines.length === 0 };
            const log = await openLog(path, what, {
              signal: abort.signal,
              onPart: (part) => {
                if (abort.signal.aborted) return;
                got = true;
                gapRef.current = placePart(lines, gapRef.current, part);
                setGap(gapRef.current);
                setCount(lines.length);
                setLoading(false);
              },
            });
            if (abort.signal.aborted) return;
            // Nothing there after all: asking again would not change that.
            if (!got) gapRef.current = undefined;
            more = log.more && !hole;
          }
          failures = 0;
        } catch (e) {
          if (abort.signal.aborted) return;
          // While tailing, a blip must not end the tail: back off and try again. So does a log that
          // is on its way, as long as each try brings some of it.
          if (got) failures = 0;
          if ((sawRunning || got) && ++failures < 6) {
            await sleep(Math.min(8000, TAIL_MS * 2 ** failures));
            continue;
          }
          setError(e);
          setLoading(false);
          setTailing(false);
          return;
        }
        setCount(lines.length);
        setGap(gapRef.current);
        setLoading(false);

        const full = more || gapRef.current !== undefined;
        // A task that has written nothing yet is opened again: PVE answers an empty log file with one
        // row "no content", which the server takes out. Kept, it would pass for line 1.
        behind = full || lines.length === 0;
        if (full) {
          if (more && lines.length >= capRef.current) {
            setCapped(true);
            setTailing(false);
            return;
          }
          continue; // more is waiting: no pause
        }
        if (runningRef.current) {
          setTailing(true);
          await sleep(TAIL_MS);
          continue;
        }
        // Stopped. If we were following it, read once more: the last lines are written
        // just before the status flips.
        if (sawRunning && !finalPass) {
          finalPass = true;
          await sleep(300);
          continue;
        }
        setTailing(false);
        return;
      }
    })();

    return () => {
      abort.abort();
      clearTimeout(timer);
    };
    // `running` is read through a ref: the loop notices the change by itself, and a
    // restart here would refetch nothing new anyway.
  }, [node, upid, enabled, run]);

  const loadMore = useCallback(() => {
    capRef.current = linesRef.current.length + LOG_AUTO_CAP;
    setRun((n) => n + 1);
  }, []);
  const retry = useCallback(() => setRun((n) => n + 1), []);

  return { lines: linesRef.current, count, gap, loading: enabled ? loading : true, tailing, capped, loadMore, error, retry };
}

/** Does this VM have a serial port (so the xterm serial console can be offered)? */
export function useHasSerial(node: string | undefined, vmid: number | undefined, enabled: boolean): boolean | undefined {
  const q = useQuery({
    queryKey: ["pve", "nodes", node ?? "", "qemu", vmid ?? 0, "config", "serial"],
    queryFn: async ({ signal }) => {
      const cfg = await pve.get<Record<string, unknown>>(pvePath("nodes", node ?? "", "qemu", vmid ?? 0, "config"), undefined, signal);
      return Object.keys(cfg).some((k) => /^serial\d+$/.test(k));
    },
    enabled: enabled && !!node && vmid !== undefined,
    staleTime: 60_000,
  });
  return q.data;
}
