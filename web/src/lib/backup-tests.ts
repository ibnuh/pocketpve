/** "Test this backup" (`/api/backup-tests`, docs/app-api.md#backup-tests): the queries and
 *  what a test and its result say in words. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import type { TestPlan, PublicRun } from "../../../server/src/restore-test-service.ts";
import type { TestEnd, TestResult } from "../../../server/src/restore-test.ts";
import { app } from "./api.ts";
import { formatRelative } from "./format.ts";
import { useSession } from "./queries.ts";

export type { TestPlan, PublicRun, TestResult, TestEnd };

export interface TestStatus {
  available: boolean;
  reason: string | null;
  active: PublicRun | null;
  leftovers: PublicRun[];
  /** Newest first, one per backup. */
  results: TestResult[];
  last: TestEnd | null;
}

export const backupTestsKey = ["host", "backup-tests"] as const;

export const backupTestsQuery = {
  queryKey: backupTestsKey,
  queryFn: ({ signal }: QueryFunctionContext) => app.get<TestStatus>("backup-tests", signal),
};

export function useBackupTests(): UseQueryResult<TestStatus> {
  const me = useSession();
  return useQuery({
    ...backupTestsQuery,
    enabled: !!me,
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.active ? 2000 : 60_000),
  });
}

export function useTestPlan(node: string, volid: string, storage: string, after: string, enabled: boolean): UseQueryResult<TestPlan> {
  return useQuery({
    queryKey: ["host", "backup-test-plan", node, volid, storage, after],
    queryFn: ({ signal }) => {
      const q = new URLSearchParams({ node, volid, ...(storage ? { storage } : {}) });
      return app.get<TestPlan>(`backup-tests/plan?${q.toString()}`, signal);
    },
    enabled,
    // A plan is what the user agrees to: not replaced under their finger.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export function useTestActions() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: backupTestsKey });
  return {
    start: async (planId: string) => {
      await app.post("backup-tests", { planId });
      await refresh();
    },
    act: async (id: string, action: "cancel" | "retry" | "forget") => {
      await app.post(`backup-tests/${id}/${action}`);
      await refresh();
    },
  };
}

/** "Restore tested 3 days ago: ...": what was checked, and no more. */
export function resultLine(r: TestResult, now = Date.now()): string {
  const ago = formatRelative(r.at, Math.max(now, r.at));
  if (r.outcome === "failed") return `Restore test failed ${ago}: ${r.message}`;
  if (r.outcome === "unsafe") return `Restore test ${ago}: ${r.message}`;
  if (r.agent === "answered") return `Restore tested ${ago}: started, ran for ${r.ranSeconds} s and the guest agent answered`;
  return `Restore tested ${ago}: started and stayed on for ${r.ranSeconds} s; what is inside was not checked`;
}

/** The same in a few words, for a list row. */
export function resultShort(r: TestResult, now = Date.now()): string {
  const ago = formatRelative(r.at, Math.max(now, r.at));
  return r.outcome === "passed" ? `restore tested ${ago}` : r.outcome === "failed" ? `restore test failed ${ago}` : `not safe to test (${ago})`;
}

export const resultTone = (r: Pick<TestResult, "outcome">) => (r.outcome === "passed" ? "text-ok" : r.outcome === "failed" ? "text-err" : "text-warn");

export interface TestStep {
  label: string;
  state: "done" | "now" | "todo";
}

const STEP_OF = { restore: 0, secure: 1, start: 2, watch: 3, stop: 4, delete: 4, leftover: 4 } as const;

export function testSteps(run: PublicRun, now: number): TestStep[] {
  const at = STEP_OF[run.phase];
  const left = run.watchUntil ? Math.ceil((run.watchUntil - now) / 1000) : 60;
  const watching = run.phase !== "watch" ? "Watch it for 60 s" : left > 0 ? `Watching it: ${Math.min(left, 60)} s left` : "Waiting for the guest agent";
  // Cleaning up after a failure or a cancel: the steps before did not necessarily happen.
  const cut = run.cancel || run.cancelled || (run.verdict !== undefined && run.verdict.outcome !== "passed");
  return [`Restore the backup to guest ${run.vmid}`, "Take out its network and host devices", "Start it", watching, "Stop and delete it"].map((label, i) => ({
    label,
    state: i < at ? (cut ? "todo" : "done") : i === at ? "now" : "todo",
  }));
}
