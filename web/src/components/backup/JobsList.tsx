import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, MoreHorizontal, Pencil, Play, Plus, Power, PowerOff, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import { describeSchedule, rereadCoverage, runPlan, type JobConfig, type StorageCoverage } from "../../lib/backups.ts";
import { formatDateTime } from "../../lib/format.ts";
import { backupSelection, neverPrunes, pruneSummary } from "../../lib/node-queries.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { useDesk } from "../../lib/media.ts";
import { BottomSheet, Button, Card, ConfirmSheet, DataTable, EmptyState, ErrorState, IconButton, Meta, Section, SheetAction, SkeletonRows, StatusBadge, StatusDot } from "../ui/index.ts";
import { JobSheet } from "./JobSheet.tsx";

export function useJobs() {
  return useQuery({
    queryKey: ["pve", "cluster", "backup"],
    queryFn: ({ signal }) => pve.get<JobConfig[]>(pvePath("cluster", "backup"), undefined, signal),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

function RunNowSheet({ job, onClose }: { job: JobConfig | null; onClose: () => void }) {
  const me = useSession();
  const guests = useGuests().data;
  const pool = useQuery({
    queryKey: ["pve", "pools", job?.pool ?? ""],
    queryFn: ({ signal }) => pve.get<{ members?: { vmid?: number }[] }>(pvePath("pools", job?.pool ?? ""), undefined, signal),
    enabled: !!job?.pool,
  });
  const members = (pool.data?.members ?? []).map((m) => m.vmid).filter((v): v is number => typeof v === "number");
  const plan = job ? runPlan(job, guests ?? [], me?.protectedVmids ?? [], members) : null;
  const count = plan?.plans.reduce((n, p) => n + String(p.body.vmid).split(",").length, 0) ?? 0;
  const nodes = plan?.plans.map((p) => p.node) ?? [];
  return (
    <ConfirmSheet
      open={!!job}
      onClose={onClose}
      tone="default"
      title="Run this backup job now?"
      subject={job?.id ?? ""}
      subjectDetail={job ? `${backupSelection(job)} → ${job.storage ?? "?"}` : undefined}
      message={
        // No count of guests while there is none to give.
        plan?.blocked || count === 0 ? undefined : (
          <>
            Backs up <span className="num">{count}</span> {count === 1 ? "guest" : "guests"} on {nodes.join(", ") || "no node"} now, with the job's
            settings{plan?.notExcluded ? `, but with the paths it leaves out on schedule: ${plan.notExcluded.join(", ")}` : ""}{plan?.protectedIncluded ? ". It includes a protected guest, so this run prunes nothing (remove=0)" : ""}. Running guests
            keep running in snapshot mode.
          </>
        )
      }
      confirmLabel="Run now"
      // Until the pool and the guests are read, "no guest" would not be true.
      blocked={
        mutationBlock(me) ??
        plan?.blocked ??
        (guests === undefined || (job?.pool && pool.isPending)
          ? "Reading the guests of this job…"
          : job?.pool && pool.isError
            ? `Could not read pool ${job.pool}: ${errorMessage(pool.error)}`
            : count === 0
              ? "This job selects no guest right now."
              : undefined)
      }
      onConfirm={async () => {
        for (const p of plan?.plans ?? []) await runTask(`Backup job ${job?.id} on ${p.node}`, () => pve.post(pvePath("nodes", p.node, "vzdump"), p.body));
      }}
    />
  );
}

const retentionText = (j: JobConfig) => {
  const keep = pruneSummary(j["prune-backups"]);
  return neverPrunes(j) ? "never prunes" : keep ? `keeps ${keep}` : "storage's retention";
};

/** The jobs as a table, for `desk:` screens. A row opens the editor; the rest is in its menu. */
function JobsTable({ rows, failing, block, onEdit, onRun, onMenu }: {
  rows: JobConfig[] | undefined;
  failing: (storage: string | undefined) => boolean | undefined;
  block: string | undefined;
  onEdit: (j: JobConfig) => void;
  onRun: (j: JobConfig) => void;
  onMenu: (j: JobConfig) => void;
}) {
  const on = (j: JobConfig) => j.enabled !== 0;
  const schedule = (j: JobConfig) => describeSchedule(j.schedule ?? "") ?? j.schedule ?? "–";
  return (
    <DataTable
      label="Backup jobs"
      rows={rows}
      rowKey={(j) => j.id}
      onOpen={onEdit}
      onMenu={onMenu}
      muted={(j) => !on(j)}
      skeleton={2}
      columns={[
        { key: "guests", label: "Guests", sort: backupSelection, render: backupSelection },
        { key: "id", label: "ID", className: "hidden w-44 @7xl:table-cell", sort: (j) => j.id, render: (j) => <span className="font-mono" title={j.id}>{j.id}</span> },
        { key: "schedule", label: "Schedule", className: "w-40", sort: schedule, render: (j) => <span className="num" title={schedule(j)}>{schedule(j)}</span> },
        {
          key: "storage",
          label: "Storage",
          className: "w-32",
          sort: (j) => j.storage,
          render: (j) => (
            <span className="flex items-center gap-1.5">
              <span className="truncate">{j.storage}</span>
              {failing(j.storage) && <TriangleAlert size={13} className="shrink-0 text-warn" aria-label="on a failing disk" />}
            </span>
          ),
        },
        { key: "mode", label: "Mode", className: "hidden w-28 @6xl:table-cell", sort: (j) => j.mode, render: (j) => j.mode ?? "–" },
        { key: "retention", label: "Retention", className: "hidden w-60 @5xl:table-cell", sort: retentionText, render: (j) => <span title={retentionText(j)}>{retentionText(j)}</span> },
        { key: "next", label: "Next run", className: "w-48", sort: (j) => (on(j) ? j["next-run"] : undefined), render: (j) => <span className="num">{on(j) ? formatDateTime(j["next-run"]) : "not scheduled"}</span> },
        {
          key: "enabled",
          label: "Enabled",
          className: "w-24",
          sort: (j) => (on(j) ? "a" : "b"),
          render: (j) => (
            <span className="flex items-center gap-1.5">
              <StatusDot tone={on(j) ? "ok" : "off"} status={on(j) ? "enabled" : "disabled"} />
              <span aria-hidden>{on(j) ? "yes" : "no"}</span>
            </span>
          ),
        },
      ]}
      actions={(j) => (
        <>
          <IconButton label={`Run now: ${backupSelection(j)} (${j.id})`} title={block ?? "Run now"} icon={<Play size={16} aria-hidden />} className="size-8" disabled={!!block} onClick={() => onRun(j)} />
          <IconButton label={`Edit ${j.id}`} title={block ?? "Edit"} icon={<Pencil size={16} aria-hidden />} className="size-8" disabled={!!block} onClick={() => onEdit(j)} />
          <IconButton label={`More for ${j.id}`} icon={<MoreHorizontal size={16} aria-hidden />} className="size-8" onClick={() => onMenu(j)} />
        </>
      )}
      actionsClass="w-30"
    />
  );
}

/** The backup jobs of the host's cluster: list, create, edit, enable/disable, run now, delete. */
export function JobsList({ storages, creating, onCreated }: {
  storages?: StorageCoverage[];
  /** At `desk:` the "New job" button is in the page header: it asks through these. */
  creating?: boolean;
  onCreated?: () => void;
}) {
  const desk = useDesk();
  const me = useSession();
  const client = useQueryClient();
  const jobs = useJobs();
  const [menu, setMenu] = useState<JobConfig | null>(null);
  const [editing, setEditing] = useState<JobConfig | "new" | null>(null);
  const [running, setRunning] = useState<JobConfig | null>(null);
  const [deleting, setDeleting] = useState<JobConfig | null>(null);
  const block = mutationBlock(me);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["pve", "cluster", "backup"] });
    void rereadCoverage(client);
  };
  const list = jobs.data;
  // A job runs on several nodes: any node's storage of that name counts.
  const failing = (s: string | undefined) => storages?.some((c) => c.storage === s && c.degraded);

  return (
    <Section
      title={desk ? undefined : "Backup jobs"}
      action={
        desk ? undefined : (
          <Button size="sm" variant="secondary" icon={<Plus size={16} aria-hidden />} disabled={!!block} onClick={() => setEditing("new")}>
            New job
          </Button>
        )
      }
    >
      {desk && (list ? list.length > 0 : !jobs.isError) ? (
        <JobsTable rows={list} failing={failing} block={block} onEdit={setEditing} onRun={setRunning} onMenu={setMenu} />
      ) : (
      <Card pad="none">
        {!list ? (
          jobs.isError ? <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} retrying={jobs.isFetching} /> : <SkeletonRows count={2} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<CalendarClock size={22} aria-hidden />}
            title="No backup job"
            description="Guests are only backed up when someone does it by hand. Create a job to back them up on a schedule."
          />
        ) : (
          list.map((j) => {
            const on = j.enabled !== 0;
            const keep = pruneSummary(j["prune-backups"]);
            return (
              <button
                key={j.id}
                type="button"
                className="pressable flex w-full items-start gap-3 px-gutter py-3 text-left"
                onClick={() => setMenu(j)}
              >
                <CalendarClock size={18} className="mt-0.5 shrink-0 text-fg-2" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 truncate text-15 font-medium">{backupSelection(j)}</span>
                    {!on && <StatusBadge className="ml-auto shrink-0" tone="off" label="disabled" />}
                  </span>
                  <span className="mt-0.5 block font-mono text-13 text-fg-3">{j.id}</span>
                  <span className="num mt-1 block text-13 leading-snug text-fg-2">
                    {describeSchedule(j.schedule ?? "") ?? j.schedule} → {j.storage}
                    {failing(j.storage) ? (
                      <span className="text-warn">
                        {" "}
                        <TriangleAlert size={12} className="inline align-[-1px]" aria-hidden /> on a failing disk
                      </span>
                    ) : null}
                  </span>
                  <span className="num block text-13 leading-snug text-fg-2">
                    {<Meta items={[j.mode, neverPrunes(j) ? "never prunes" : keep ? `keeps ${keep}` : "storage's retention", on ? `next ${formatDateTime(j["next-run"])}` : "not scheduled"]} />}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </Card>
      )}

      <BottomSheet open={!!menu} onClose={() => setMenu(null)} title={menu ? backupSelection(menu) : ""} subtitle={menu?.id} pad="none" desktopMode="menu">
        {menu && (
          <div className="pb-2">
            {block && <p className="px-gutter pb-2 text-13 text-fg-2">{block}</p>}
            <SheetAction
              icon={<Play size={18} aria-hidden />}
              label="Run now"
              disabled={!!block}
              onClick={() => {
                const j = menu;
                setMenu(null);
                setRunning(j);
              }}
            />
            <SheetAction
              icon={<Pencil size={18} aria-hidden />}
              label="Edit"
              disabled={!!block}
              onClick={() => {
                const j = menu;
                setMenu(null);
                setEditing(j);
              }}
            />
            <SheetAction
              icon={menu.enabled !== 0 ? <PowerOff size={18} aria-hidden /> : <Power size={18} aria-hidden />}
              label={menu.enabled !== 0 ? "Disable" : "Enable"}
              description={menu.enabled !== 0 ? "Keep it, but stop running it on schedule" : "Run it on schedule again"}
              disabled={!!block}
              onClick={() => {
                const j = menu;
                setMenu(null);
                void runTask(`${j.enabled !== 0 ? "Disable" : "Enable"} backup job ${j.id}`, () =>
                  pve.put(pvePath("cluster", "backup", j.id), { enabled: j.enabled !== 0 ? 0 : 1 }),
                ).then(refresh);
              }}
            />
            <SheetAction
              icon={<Trash2 size={18} aria-hidden />}
              label="Delete job"
              description="Its backups stay on the storage"
              tone="danger"
              disabled={!!block}
              onClick={() => {
                const j = menu;
                setMenu(null);
                setDeleting(j);
              }}
            />
          </div>
        )}
      </BottomSheet>

      <JobSheet open={editing !== null || !!creating} onClose={() => { setEditing(null); onCreated?.(); }} {...(editing && editing !== "new" ? { job: editing } : {})} {...(storages ? { coverage: storages } : {})} />
      <RunNowSheet job={running} onClose={() => setRunning(null)} />
      <ConfirmSheet
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title="Delete this backup job?"
        subject={deleting?.id ?? ""}
        subjectDetail={deleting ? `${backupSelection(deleting)} → ${deleting.storage ?? "?"}` : undefined}
        message="The schedule stops; backups it already made stay on the storage."
        confirmLabel="Delete job"
        typeToConfirm={deleting?.id}
        blocked={block}
        onConfirm={async () => {
          if (deleting) await runTask(`Delete backup job ${deleting.id}`, () => pve.del(pvePath("cluster", "backup", deleting.id)));
          refresh();
        }}
      />
    </Section>
  );
}
