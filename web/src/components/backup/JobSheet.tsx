import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, ShieldAlert } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { ApiError, pve, pvePath } from "../../lib/api.ts";
import {
  SCHEDULE_PRESETS,
  describeSchedule,
  effectiveForm,
  includesProtected,
  jobBody,
  jobToForm,
  newJobForm,
  newJobId,
  rereadCoverage,
  touchesGuarded,
  useScheduleRuns,
  validateJob,
  type FormErrors,
  type JobConfig,
  type JobForm,
  type Retention,
  type Selection,
  type StorageCoverage,
} from "../../lib/backups.ts";
import { formatDateTime } from "../../lib/format.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Chip, Gap, Segmented, Select, Switch, TextField } from "../ui/index.ts";
import { AllowBackupSheet } from "./AllowBackupSheet.tsx";

/** A storage as `GET storage` lists it (cluster-wide configuration). */
export interface StorageConfig {
  storage: string;
  type: string;
  content?: string;
  disable?: 0 | 1;
  shared?: 0 | 1;
}

export function useStorageConfig() {
  return useQuery({
    queryKey: ["pve", "storage-config"],
    queryFn: ({ signal }) => pve.get<StorageConfig[]>("storage", undefined, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

const SELECTIONS: { value: Selection; label: string }[] = [
  { value: "all", label: "All" },
  { value: "include", label: "Pick" },
  { value: "exclude", label: "All except" },
  { value: "pool", label: "Pool" },
];
const RETENTIONS: { value: Retention; label: string }[] = [
  { value: "keep", label: "Keep" },
  { value: "storage", label: "Storage's" },
  { value: "never", label: "Never prune" },
];

function NextRuns({ schedule }: { schedule: string }) {
  const deferred = useDeferredValue(schedule.trim());
  const runs = useScheduleRuns(deferred);
  const words = describeSchedule(deferred);
  return (
    <div className="-mt-2 flex items-start gap-2 text-13 leading-snug text-fg-2" aria-live="polite">
      <CalendarClock size={15} className="mt-0.5 shrink-0" aria-hidden />
      <span className="num min-w-0">
        {words ?? (deferred ? "Custom schedule" : "No schedule")}
        {runs.data?.length ? <><Gap />next: {runs.data.map((t) => formatDateTime(t)).join(", ")}</> : null}
        {runs.isError && deferred ? <span className="text-err"><Gap />Proxmox does not understand this schedule</span> : null}
      </span>
    </div>
  );
}

/** Create or edit a backup job. `job` absent: a new one. */
export function JobSheet({
  open,
  onClose,
  job,
  coverage,
}: {
  open: boolean;
  onClose: () => void;
  job?: JobConfig;
  /** For the storage hints: which storages share a disk, which disks fail. */
  coverage?: StorageCoverage[];
}) {
  const me = useSession();
  const client = useQueryClient();
  const guests = useGuests().data;
  const storages = useStorageConfig().data;
  const protectedVmids = me?.protectedVmids ?? [];
  const backupStores = useMemo(() => (storages ?? []).filter((s) => !s.disable && (s.content ?? "").split(",").includes("backup")), [storages]);
  const others = useMemo(
    () => (storages ?? []).filter((s) => !s.disable && !(s.content ?? "").split(",").includes("backup") && ["dir", "nfs", "cifs", "cephfs"].includes(s.type)),
    [storages],
  );
  const [f, setF] = useState<JobForm>(() => (job ? jobToForm(job) : newJobForm()));
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState(false);
  const [allow, setAllow] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    // A new job defaults to a storage that is not on a failing disk, preferably not `local` (the boot disk).
    const healthy = backupStores.filter((s) => !coverage?.some((c) => c.storage === s.storage && c.degraded));
    setF(job ? jobToForm(job) : newJobForm((healthy.find((s) => s.storage !== "local") ?? healthy[0] ?? backupStores[0])?.storage ?? ""));
    setErrors({});
    setBusy(false);
    // Only when the sheet opens: later polls must not reset what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, job?.id]);

  const set = <K extends keyof JobForm>(k: K, v: JobForm[K]) => setF((x) => ({ ...x, [k]: v }));
  const prot = includesProtected(f, protectedVmids);
  // New job: the rules apply at once. An edit: only when it changes guests, mode or pruning.
  const forced = prot && (!job || touchesGuarded(f, job));
  const shown = forced ? effectiveForm(f, protectedVmids) : f;
  const block = mutationBlock(me);
  const protNames = protectedVmids.join(", ");

  const toggleVmid = (vmid: number) => set("vmids", f.vmids.includes(vmid) ? f.vmids.filter((v) => v !== vmid) : [...f.vmids, vmid].sort((a, b) => a - b));

  const save = async () => {
    const e = validateJob(forced ? shown : f);
    setErrors(e);
    if (Object.keys(e).length) return;
    setBusy(true);
    try {
      const body = jobBody(f, protectedVmids, job, job ? undefined : newJobId());
      if (job && !Object.keys(body).length) {
        onClose();
        return;
      }
      await runTask(job ? `Save backup job ${job.id}` : "Create backup job", () => (job ? pve.put(pvePath("cluster", "backup", job.id), body) : pve.post(pvePath("cluster", "backup"), body)), {
        rethrow: true,
      });
      void rereadCoverage(client);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.errors) setErrors(Object.fromEntries(Object.entries(err.errors).map(([k, v]) => [k, String(v)])));
      else setErrors({ form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  };

  // One row per node for a storage that is not shared: any of them may carry the warning.
  const sameDisk = (s: string) => coverage?.find((c) => c.storage === s && c.sameDeviceAs.length)?.sameDeviceAs ?? [];
  const failing = (s: string) => {
    const d = coverage?.filter((c) => c.storage === s).flatMap((c) => c.device?.disks ?? []).find((x) => x.problems.length);
    return d ? d.devpath.replace(/^\/dev\//, "") : undefined;
  };
  const guestList = (guests ?? []).filter((g) => !g.template).sort((a, b) => a.vmid - b.vmid);

  return (
    <>
      <BottomSheet
        open={open && allow === null}
        onClose={onClose}
        locked={busy}
        desktopMode="drawer"
        title={job ? `Edit ${job.id}` : "New backup job"}
        subtitle={job ? "Backup job" : "Runs on schedule, on every node with selected guests"}
        footer={
          <Button full variant="primary" loading={busy} disabled={!!block} onClick={() => void save()}>
            {job ? "Save" : "Create job"}
          </Button>
        }
      >
        <div className="space-y-4">
          {block && <p className="text-13 text-fg-2">{block}</p>}
          <div>
            <div className="mb-1.5 text-13 font-medium text-fg-2">Guests</div>
            <Segmented label="Which guests" items={SELECTIONS} value={f.selection} onChange={(v) => setF((x) => ({ ...x, selection: v, vmids: v === x.selection ? x.vmids : [] }))} className="flex w-full" />
            {(f.selection === "include" || f.selection === "exclude") && (
              <div className="mt-2.5">
                <p className="mb-2 text-13 text-fg-2">{f.selection === "include" ? "Back up these:" : "Leave these out:"}</p>
                <div className="flex flex-wrap gap-1.5">
                  {guestList.map((g) => (
                    <Chip key={g.vmid} selected={f.vmids.includes(g.vmid)} onClick={() => toggleVmid(g.vmid)}>
                      <span className="num">{g.vmid}</span> {g.name ?? GUEST_KIND[g.type].short}
                    </Chip>
                  ))}
                </div>
                {errors.vmids && <p className="mt-1.5 text-13 text-err">{errors.vmids}</p>}
              </div>
            )}
            {f.selection === "pool" && <TextField className="mt-2.5" label="Pool" value={f.pool} onChange={(v) => set("pool", v)} error={errors.pool} mono />}
          </div>

          {prot && (
            <div className="flex items-start gap-2.5 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden />
              <span>
                {f.selection === "pool" ? "A pool may include" : "Includes"} protected guest {protNames}.{" "}
                {forced
                  ? "So this job uses snapshot mode and never prunes (remove=0): its old backups pile up until you delete them. To keep a retention for the others, leave the protected guest out here and give it a job of its own."
                  : "This job was set up before; changing guests, mode or retention here makes it snapshot-only and never pruning."}
              </span>
            </div>
          )}

          <div>
            <Select
              label="Storage"
              value={f.storage}
              onChange={(v) => set("storage", v)}
              error={errors.storage}
              options={[
                ...(f.storage && !backupStores.some((s) => s.storage === f.storage) ? [{ value: f.storage, label: `${f.storage} (backups not allowed)` }] : []),
                ...(f.storage ? [] : [{ value: "", label: "Pick a storage" }]),
                ...backupStores.map((s) => ({
                  value: s.storage,
                  label: `${s.storage}${failing(s.storage) ? ` · disk ${failing(s.storage)} failing` : ""}`,
                })),
              ]}
            />
            {others.length > 0 && (
              <div className="mt-2 text-13 leading-snug text-fg-2">
                <p>
                  Not offered: {others.map((s) => s.storage).join(", ")}. {others.length === 1 ? "It holds" : "They hold"} disks, ISOs or templates, but{" "}
                  <span className="font-mono">backup</span> is not one of {others.length === 1 ? "its" : "their"} content types.
                  {others
                    .filter((s) => sameDisk(s.storage).length)
                    .map((s) => ` ${s.storage} shares a disk with ${sameDisk(s.storage).join(", ")}: not a second copy.`)
                    .join("")}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {others.map((s) => (
                    <Button key={s.storage} size="sm" variant="secondary" disabled={!!block} onClick={() => setAllow(s.storage)}>
                      Allow backups on {s.storage}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-4">
            <TextField
              label="Schedule"
              value={f.schedule}
              onChange={(v) => set("schedule", v)}
              error={errors.schedule}
              mono
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              hint="Proxmox calendar event: 02:00, sun 03:00, mon..fri 22:30, */6:00"
            />
            <NextRuns schedule={f.schedule} />
            <div className="flex flex-wrap gap-1.5">
              {SCHEDULE_PRESETS.map((p) => (
                <Chip key={p.value} selected={f.schedule.trim() === p.value} onClick={() => set("schedule", p.value)}>
                  {p.label}
                </Chip>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Select
              label="Mode"
              value={shown.mode}
              disabled={forced}
              onChange={(v) => set("mode", v)}
              options={[
                { value: "snapshot", label: "Snapshot" },
                { value: "suspend", label: "Suspend" },
                { value: "stop", label: "Stop" },
              ]}
            />
            <Select
              label="Compression"
              value={f.compress}
              onChange={(v) => set("compress", v)}
              options={[
                // Only for a job that stores none: there is no way back to it once one is set.
                ...(job && !jobToForm(job).compress ? [{ value: "" as const, label: "Default" }] : []),
                { value: "zstd", label: "ZSTD (fast, good)" },
                { value: "gzip", label: "GZIP" },
                { value: "lzo", label: "LZO" },
                { value: "0", label: "None" },
              ]}
            />
          </div>

          <div>
            <div className="mb-1.5 text-13 font-medium text-fg-2">Retention</div>
            {forced ? (
              <p className="text-13 leading-snug text-fg-2">Never prune: every backup is kept (protected guest included).</p>
            ) : (
              <>
                <Segmented label="Retention" items={RETENTIONS} value={f.retention} onChange={(v) => set("retention", v)} className="flex w-full" />
                {f.retention === "keep" && (
                  <div className="mt-2.5 grid grid-cols-2 gap-3">
                    <TextField label="Last" inputMode="numeric" value={f.keepLast} onChange={(v) => set("keepLast", v)} error={errors.keepLast} />
                    <TextField label="Daily" inputMode="numeric" value={f.keepDaily} onChange={(v) => set("keepDaily", v)} error={errors.keepDaily} />
                    <TextField label="Weekly" inputMode="numeric" value={f.keepWeekly} onChange={(v) => set("keepWeekly", v)} error={errors.keepWeekly} />
                    <TextField label="Monthly" inputMode="numeric" value={f.keepMonthly} onChange={(v) => set("keepMonthly", v)} error={errors.keepMonthly} />
                  </div>
                )}
                {f.retention === "keep" && Object.keys(f.keepOther).length > 0 && (
                  <p className="mt-2 text-13 leading-snug text-fg-2">
                    Also kept as set elsewhere: <span className="font-mono">{Object.entries(f.keepOther).map(([k, v]) => `${k}=${v}`).join(", ")}</span>
                  </p>
                )}
                {f.retention === "storage" && <p className="mt-2 text-13 leading-snug text-fg-2">Prunes by the target storage's own retention setting (keep everything when it has none).</p>}
                {f.retention === "never" && <p className="mt-2 text-13 leading-snug text-fg-2">Keeps every backup (remove=0). Delete old ones by hand.</p>}
              </>
            )}
          </div>

          <div className="space-y-4 desk:grid desk:grid-cols-2 desk:items-start desk:gap-3 desk:space-y-0">
            <TextField label="Notes" value={f.notesTemplate} onChange={(v) => set("notesTemplate", v)} mono hint="Written on each backup: {{guestname}}, {{node}}, {{vmid}}, {{cluster}}" />
            <TextField label="Comment" value={f.comment} onChange={(v) => set("comment", v)} />
          </div>

          <Select
            label="Notifications"
            value={f.notify}
            onChange={(v) => set("notify", v)}
            options={[
              { value: "auto", label: "Default (Proxmox decides)" },
              { value: "notification-system", label: "Notification system" },
              { value: "legacy-sendmail", label: "E-mail (sendmail)" },
              { value: "none", label: "None" },
            ]}
          />
          {f.notify === "legacy-sendmail" && (
            <div className="grid grid-cols-2 gap-3">
              <TextField label="E-mail to" type="email" value={f.mailto} onChange={(v) => set("mailto", v)} error={errors.mailto} />
              <Select
                label="When"
                value={f.mailWhen}
                onChange={(v) => set("mailWhen", v)}
                options={[
                  { value: "always", label: "Always" },
                  { value: "failure", label: "On failure" },
                ]}
              />
            </div>
          )}

          <Switch label="Enabled" checked={f.enabled} onChange={(v) => set("enabled", v)} />
          {errors.form && <p tabIndex={-1} className="select-text text-13 text-err">{errors.form}</p>}
          {Object.entries(errors)
            .filter(([k]) => !["form", "vmids", "pool", "storage", "schedule", "keepLast", "keepDaily", "keepWeekly", "keepMonthly", "mailto"].includes(k))
            .map(([k, v]) => (
              <p key={k} tabIndex={-1} className="select-text text-13 text-err">
                {k}: {v}
              </p>
            ))}
        </div>
      </BottomSheet>
      {allow && (
        <AllowBackupSheet
          open
          onClose={() => setAllow(null)}
          storage={allow}
          sameDiskAs={sameDisk(allow)}
          {...(failing(allow) ? { failingDisk: failing(allow) } : {})}
        />
      )}
    </>
  );
}
