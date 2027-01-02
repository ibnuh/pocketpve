import { useQueryClient } from "@tanstack/react-query";
import { Plus, RotateCw } from "lucide-react";
import { useMemo, useState } from "react";
import { ago } from "../components/backup/CoverageTables.tsx";
import { Findings } from "../components/backup/Findings.tsx";
import { GuestRows } from "../components/backup/GuestRows.tsx";
import { JobsList } from "../components/backup/JobsList.tsx";
import { Orphans } from "../components/backup/Orphans.tsx";
import { Runs } from "../components/backup/Runs.tsx";
import { Storages } from "../components/backup/Storages.tsx";
import { TestsCard } from "../components/backup/TestsCard.tsx";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { useUrlParam } from "../components/node/url.ts";
import { After, Button, Card, ErrorState, Freshness, Gap, IconButton, Page, Select, SkeletonRows, Tabs } from "../components/ui/index.ts";
import type { PageReads } from "../lib/ahead.ts";
import { app, errorMessage } from "../lib/api.ts";
import { backupTestsQuery, useBackupTests } from "../lib/backup-tests.ts";
import { coverageKey, coverageQuery, filterGuests, useCoverage, type Coverage, type GuestFilter } from "../lib/backups.ts";
import { sameSession } from "../lib/host-memory.ts";
import { scrollMotion, useDesk } from "../lib/media.ts";
import { mutationBlock, useSession } from "../lib/queries.ts";
import { rememberedCount } from "../lib/remembered.ts";
import { toast } from "../lib/toast.ts";

type Tab = "coverage" | "jobs" | "runs";
const TABS: Tab[] = ["coverage", "jobs", "runs"];
const DAYS = ["1", "2", "3", "7", "14"] as const;
type Days = (typeof DAYS)[number];

export const reads: PageReads = ({ search }) => {
  const days = search.get("days");
  return [coverageQuery(Number(DAYS.find((d) => d === days) ?? "2")), backupTestsQuery];
};

export default function Backups() {
  const [tab, setTab] = useUrlParam<Tab>("tab", "coverage", TABS);
  const [days, setDays] = useUrlParam<Days>("days", "2", DAYS);
  const [filter, setFilter] = useUrlParam<GuestFilter>("show", "all", ["all", "attention", "stale", "nojob", "single", "skipped"]);
  const q = useCoverage(Number(days));
  const client = useQueryClient();
  const tests = useBackupTests();
  const c = q.data;
  const [refreshing, setRefreshing] = useState(false);
  const desk = useDesk();
  const [creating, setCreating] = useState(false);
  const block = mutationBlock(useSession());
  const counts = useMemo(() => (c ? filterGuests(c.guests, "attention").length : undefined), [c]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const current = sameSession();
      const fresh = await app.get<Coverage>(`backups?days=${days}&fresh=1`);
      if (current()) client.setQueryData(coverageKey(Number(days)), fresh);
    } catch (e) {
      toast("Could not read again", { tone: "error", detail: errorMessage(e) });
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Page
      desk
      back="/storage"
      inSidebar
      title="Backups"
      subtitle={c ? <span className="num">{c.summary.guests} {c.summary.guests === 1 ? "guest" : "guests"}<Gap />{c.runs.filter((r) => r.vmid === null).length ? `last job ${ago(c.runs.find((r) => r.vmid === null)?.starttime)}` : "no job runs"}</span> : "Reading backups…"}
      actions={
        <>
          <IconButton label="Read again" icon={<RotateCw size={20} className={refreshing ? "animate-spin" : undefined} aria-hidden />} onClick={() => void refresh()} />
          {desk && tab === "jobs" && (
            <Button size="sm" className="ml-2" icon={<Plus size={16} aria-hidden />} disabled={!!block} title={block} onClick={() => setCreating(true)}>
              New job
            </Button>
          )}
        </>
      }
      toolbar={
        <Tabs
          label="Backup sections"
          items={[
            {
              value: "coverage",
              // Room for the count, so the tabs beside it stay put when it arrives.
              label: c ? (
                "Coverage"
              ) : (
                <>
                  Coverage
                  <span className="num invisible ml-1.5" aria-hidden>
                    0
                  </span>
                </>
              ),
              ...(counts ? { count: counts } : {}),
            },
            { value: "jobs", label: "Jobs" },
            { value: "runs", label: "Runs", ...(c?.failStreak ? { count: c.failStreak } : {}) },
          ]}
          value={tab}
          onChange={setTab}
        />
      }
    >
      <TestsCard />
      {tab === "jobs" ? (
        <JobsList {...(c ? { storages: c.storages } : {})} creating={creating} onCreated={() => setCreating(false)} />
      ) : !c ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <Card pad="none">
            <SkeletonRows count={6} />
          </Card>
        )
      ) : tab === "runs" ? (
        <Runs c={c} />
      ) : (
        <>
          <Findings
            c={c}
            onFilter={(f) => {
              setFilter(f);
              requestAnimationFrame(() => document.getElementById("backup-guests")?.scrollIntoView({ behavior: scrollMotion(), block: "start" }));
            }}
          />
          <div id="backup-guests" className="scroll-mt-28">
            <GuestRows
              c={c}
              filter={filter}
              setFilter={setFilter}
              ageLimit={
                <Select compact label="Old after" value={days} onChange={setDays} options={DAYS.map((d) => ({ value: d, label: `Old after ${d} ${d === "1" ? "day" : "days"}` }))} />
              }
            />
          </div>
          <After ready={!tests.isPending || rememberedCount("testResults", 0) === 0}>
            <Orphans c={c} />
            <Storages c={c} />
            <Freshness className="px-1 text-13" updatedAt={q.dataUpdatedAt} stale={q.isError} />
          </After>
        </>
      )}
      <DockSpacer />
    </Page>
  );
}
