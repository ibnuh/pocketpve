/** The Backups screen's lists as tables, for `desk:` screens. */
import { Archive, CircleSlash, ExternalLink, Info, MoreHorizontal, TestTube, Trash2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router";
import { resultShort, resultTone, type TestResult } from "../../lib/backup-tests.ts";
import { guestTone, setSkipped, type BackupVolume, type Coverage, type GuestCoverage, type StorageCoverage } from "../../lib/backups.ts";
import { errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatDateTime, formatDuration, formatRelative } from "../../lib/format.ts";
import { GUEST_KIND, guestPath } from "../../lib/guests.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, DataTable, IconButton, SheetAction, StatusDot, type Column } from "../ui/index.ts";

export const label = (g: Pick<GuestCoverage, "type" | "vmid" | "name">) => g.name || `${GUEST_KIND[g.type].short} ${g.vmid}`;
export const kind = (g: Pick<GuestCoverage, "type" | "vmid">) => `${GUEST_KIND[g.type].short} ${g.vmid}`;
export const ago = (s: number | undefined | null) => (s ? formatRelative(s * 1000) : "never");

/** How a guest's row reads: its tone and what is wrong with it. */
export function guestState(g: GuestCoverage, tested: TestResult | undefined) {
  // One copy alone is raised by the summary above: it does not colour the row too.
  const onlyOneCopy = g.singleCopy && tested?.outcome !== "failed" && !g.stale && !g.noJob && g.lastAttempt?.ok !== false && !g.excludedVolumes.some((v) => v.reason === "disabled");
  const raw = guestTone(g);
  const tone = raw === "warn" && onlyOneCopy ? "ok" : raw;
  const flags = [
    g.last !== null && g.stale ? "old" : null,
    g.unknown ? "node offline" : null,
    g.noJob && !g.template ? "no job" : null,
    g.jobUnknown ? "job not known" : null,
    g.onDegradedOnly ? "failing disk" : null,
    g.lastAttempt?.ok === false && !g.skipped ? "last run failed" : null,
    g.excludedVolumes.some((v) => v.reason === "disabled") ? "backup=0 disk" : null,
  ].filter(Boolean) as string[];
  const word = tone === "ok" ? "backed up" : tone === "off" ? (g.skipped ? "no backup needed" : "template") : g.unknown ? "not known" : "needs attention";
  return { tone, flags, word };
}

/** Every finding about a guest in words, for the status column. */
function statusText(g: GuestCoverage, flags: string[]): string {
  if (g.skipped) return "no backup needed";
  const missing = g.last ? null : g.unknown ? "backups not read" : g.template ? null : "no backup";
  const oneCopy = g.singleCopy && !g.onDegradedOnly ? "one copy" : null;
  return [missing, oneCopy, ...flags].filter(Boolean).join(" · ") || (g.template ? "template" : "ok");
}

const copies = (g: GuestCoverage) => (g.unread ? (g.copies ? `at least ${g.copies}` : "?") : g.copies);
const RANK = { err: 3, warn: 2, ok: 1, off: 0 } as const;

export function GuestCoverageTable({ rows, testOf, onOpen, onMenu, onTest }: {
  rows: GuestCoverage[] | undefined;
  testOf: (g: GuestCoverage) => TestResult | undefined;
  onOpen: (g: GuestCoverage) => void;
  onMenu: (g: GuestCoverage) => void;
  onTest: (g: GuestCoverage) => void;
}) {
  const me = useSession();
  const navigate = useNavigate();
  const block = mutationBlock(me);
  // Stay the same while the rows do, so that a sheet that opens does not draw every row again.
  const columns = useMemo<Column<GuestCoverage>[]>(
    () => [
        {
          key: "name",
          label: "Guest",
          className: "w-44",
          sort: label,
          render: (g) => {
            const s = guestState(g, testOf(g));
            return (
              <span className="flex items-center gap-2.5">
                <StatusDot tone={s.tone} status={s.word} />
                <span className="truncate" title={label(g)}>{label(g)}</span>
              </span>
            );
          },
        },
        { key: "id", label: "ID", className: "w-20", sort: (g) => String(g.vmid), render: (g) => <span className="num">{kind(g)}</span> },
        { key: "last", label: "Last backup", className: "hidden w-36 @5xl:table-cell", sort: (g) => g.last?.at, render: (g) => <span className="num">{g.last ? formatDateTime(g.last.at) : "–"}</span> },
        { key: "age", label: "Age", className: "w-24", sort: (g) => (g.last ? Date.now() / 1000 - g.last.at : undefined), render: (g) => <span className="num">{g.last ? ago(g.last.at) : g.unknown ? "?" : "never"}</span> },
        { key: "copies", label: "Copies", className: "w-24", align: "right", sort: (g) => g.copies, render: (g) => <span title={g.count ? `${g.count} backups, ${formatBytes(g.bytes)}` : undefined}>{copies(g)}</span> },
        { key: "where", label: "Where", className: "w-36", sort: (g) => g.storages.join(", "), render: (g) => <span title={g.storages.join(", ")}>{g.storages.join(", ") || "–"}</span> },
        {
          key: "job",
          label: "Job",
          className: "hidden w-52 @7xl:table-cell",
          sort: (g) => g.jobs.join(", "),
          render: (g) => {
            const text = g.jobs.length ? g.jobs.join(", ") : g.template ? "template" : g.jobUnknown ? "not known" : "none";
            return <span className={g.jobs.length ? "font-mono" : undefined} title={text}>{text}</span>;
          },
        },
        {
          key: "test",
          label: "Restore test",
          className: "hidden w-36 @5xl:table-cell",
          sort: (g) => testOf(g)?.at,
          render: (g) => {
            const t = testOf(g);
            // The column says "restore test" already.
            const text = t && resultShort(t).replace(/^restore test(ed)? /, "");
            return t ? <span className={resultTone(t)} title={resultShort(t)}>{t.outcome === "passed" ? `passed ${text}` : text}</span> : "–";
          },
        },
        {
          key: "status",
          label: "Status",
          sort: (g) => RANK[guestState(g, testOf(g)).tone],
          render: (g) => {
            const s = guestState(g, testOf(g));
            const text = statusText(g, s.flags);
            return <span className={cx(s.tone === "err" ? "text-err" : s.tone === "warn" && "text-warn")} title={text}>{text}</span>;
          },
        },
    ],
    [testOf],
  );
  const actions = useCallback(
    (g: GuestCoverage) => (
        <>
          <IconButton label={`Test newest backup of ${label(g)}`} title={block ?? "Test newest backup"} icon={<TestTube size={16} aria-hidden />} className="size-8" disabled={!g.last || !!block} onClick={() => onTest(g)} />
          <IconButton label={`Backups of ${label(g)}`} icon={<Archive size={16} aria-hidden />} className="size-8" onClick={() => void navigate(`/guests/${g.type}/${g.vmid}?tab=backups`)} />
          <IconButton label={`More for ${label(g)}`} icon={<MoreHorizontal size={16} aria-hidden />} className="size-8" onClick={() => onMenu(g)} />
        </>
    ),
    [block, navigate, onMenu, onTest],
  );
  return (
    <DataTable
      label="Guests"
      long
      rows={rows}
      rowKey={(g) => `${g.type}/${g.vmid}`}
      onOpen={onOpen}
      onMenu={onMenu}
      muted={(g) => g.template || g.skipped}
      version={(g) => {
        const t = testOf(g);
        return `${ago(g.last?.at)} ${t ? resultShort(t) : ""}`;
      }}
      skeleton={10}
      columns={columns}
      actionsClass="w-30"
      actions={actions}
    />
  );
}

/** A guest's actions, at the button or the right click that asked for them. */
export function GuestMenu({ g, onClose, onOpen, onTest }: { g: GuestCoverage | null; onClose: () => void; onOpen: (g: GuestCoverage) => void; onTest: (g: GuestCoverage) => void }) {
  const me = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const block = mutationBlock(me);
  const run = (act: (g: GuestCoverage) => void) => () => {
    if (!g) return;
    onClose();
    act(g);
  };
  return (
    <BottomSheet open={!!g} onClose={onClose} title={g ? label(g) : ""} subtitle={g ? `${kind(g)} on ${g.node}` : ""} pad="none" desktopMode="menu">
      {g && (
        <>
          <SheetAction icon={<Info size={18} aria-hidden />} label="Details" onClick={run(onOpen)} />
          <SheetAction icon={<TestTube size={18} aria-hidden />} label="Test newest backup" description={block} disabled={!g.last || !!block} onClick={run(onTest)} />
          <SheetAction icon={<Archive size={18} aria-hidden />} label={`Backups of ${label(g)}`} onClick={run((x) => void navigate(`/guests/${x.type}/${x.vmid}?tab=backups`))} />
          <SheetAction icon={<ExternalLink size={18} aria-hidden />} label="Open the guest" onClick={run((x) => void navigate(guestPath({ type: x.type, vmid: x.vmid })))} />
          {!g.template && (
            <SheetAction
              icon={<CircleSlash size={18} aria-hidden />}
              label={g.skipped ? "Backups needed" : "No backup needed"}
              description="Backup warnings for this guest"
              onClick={run((x) => void setSkipped(client, [x], !x.skipped).catch((e: unknown) => toast("Could not save", { tone: "error", detail: errorMessage(e) })))}
            />
          )}
        </>
      )}
    </BottomSheet>
  );
}

type Orphan = Coverage["orphans"][number];

export function OrphanTable({ rows, blockOf, onOpen, onDelete }: { rows: Orphan[]; blockOf: (vmid: number) => string | undefined; onOpen: (o: Orphan) => void; onDelete: (v: BackupVolume[]) => void }) {
  const prot = (o: Orphan) => o.volumes.filter((v) => v.protected).length;
  const where = (o: Orphan) => [...new Set(o.volumes.map((v) => v.storage))].join(", ");
  return (
    <DataTable
      label="Orphaned backups"
      rows={rows}
      rowKey={(o) => String(o.vmid)}
      onOpen={onOpen}
      columns={[
        { key: "guest", label: "Guest", className: "w-44", sort: (o) => String(o.vmid), render: (o) => <span className="num">Guest {o.vmid}</span> },
        { key: "count", label: "Backups", className: "w-28", align: "right", sort: (o) => o.volumes.length, render: (o) => o.volumes.length },
        { key: "size", label: "Size", className: "w-28", align: "right", sort: (o) => o.bytes, render: (o) => formatBytes(o.bytes) },
        { key: "last", label: "Newest", className: "w-44", sort: (o) => o.last, render: (o) => <span className="num">{formatDateTime(o.last)}</span> },
        { key: "protected", label: "Protected", className: "w-28", align: "right", sort: prot, render: (o) => prot(o) || "–" },
        { key: "where", label: "Where", sort: where, render: where },
      ]}
      actionsClass="w-16"
      actions={(o) => {
        const removable = o.volumes.filter((v) => !v.protected);
        const block = blockOf(o.vmid);
        return (
          <IconButton
            label={`Delete the unprotected backups of guest ${o.vmid}`}
            title={block ?? (removable.length ? `Delete ${removable.length} unprotected` : "All are protected")}
            icon={<Trash2 size={16} aria-hidden />}
            className="size-8"
            disabled={!!block || !removable.length}
            onClick={() => onDelete(removable)}
          />
        );
      }}
    />
  );
}

const diskName = (devpath: string) => devpath.replace(/^\/dev\//, "");

export function BackupStorageTable({ rows, several, block, onAllow }: { rows: StorageCoverage[]; several: boolean; block: string | undefined; onAllow: (s: StorageCoverage) => void }) {
  const navigate = useNavigate();
  const disk = (s: StorageCoverage) => s.device?.disks.map((d) => diskName(d.devpath)).join(" + ") || (s.shared ? "shared" : "unknown");
  const problems = (s: StorageCoverage) =>
    (s.device?.disks ?? [])
      .filter((d) => d.problems.length)
      .map((d) => `${diskName(d.devpath)}: ${d.problems.join(", ")}`)
      .join("; ");
  const state = (s: StorageCoverage) => (problems(s) ? `failing disk, ${problems(s)}` : !s.allowsBackup ? `no backups allowed, holds ${s.content.join(", ") || "nothing"}` : !s.readable ? "backups not read" : s.degraded ? "failing disk" : "");
  return (
    <DataTable
      label="Backup storages"
      rows={rows}
      rowKey={(s) => `${s.node}/${s.storage}`}
      onOpen={(s) => void navigate(`/storage/${encodeURIComponent(s.storage)}`)}
      columns={[
        { key: "storage", label: "Storage", className: "w-44", sort: (s) => s.storage, render: (s) => s.storage },
        ...(several ? [{ key: "node", label: "Node", className: "w-28", sort: (s: StorageCoverage) => s.node, render: (s: StorageCoverage) => s.node }] : []),
        { key: "backups", label: "Backups", className: "w-28", align: "right" as const, sort: (s: StorageCoverage) => (s.allowsBackup && s.readable ? s.backups : undefined), render: (s: StorageCoverage) => (s.allowsBackup && s.readable ? s.backups : "–") },
        { key: "size", label: "Size", className: "w-28", align: "right" as const, sort: (s: StorageCoverage) => (s.allowsBackup && s.readable ? s.bytes : undefined), render: (s: StorageCoverage) => (s.allowsBackup && s.readable ? formatBytes(s.bytes) : "–") },
        { key: "disk", label: "Disk", className: "w-24", sort: disk, render: disk },
        { key: "same", label: "Same disk as", className: "w-40", sort: (s: StorageCoverage) => s.sameDeviceAs.join(", "), render: (s: StorageCoverage) => s.sameDeviceAs.join(", ") || "–" },
        {
          key: "state",
          label: "State",
          sort: state,
          render: (s: StorageCoverage) => <span className={s.degraded || problems(s) ? "text-err" : undefined} title={state(s)}>{state(s)}</span>,
        },
      ]}
      actionsClass="w-40"
      actions={(s) =>
        !s.allowsBackup && (
          <Button size="sm" variant="secondary" disabled={!!block} title={block} aria-label={`Allow backups on ${s.storage}`} onClick={() => onAllow(s)}>
            Allow backups
          </Button>
        )
      }
    />
  );
}

type Run = Coverage["runs"][number];

export function RunsTable({ rows, names }: { rows: Run[]; names: ReadonlyMap<number, string> }) {
  const word = (r: Run) => (r.ok === null ? "running" : r.ok ? "ok" : "failed");
  const what = (r: Run) => (r.vmid === null ? "Backup job" : `Backup of ${names.get(r.vmid) ?? `guest ${r.vmid}`}`);
  const error = (r: Run) => (r.ok !== false ? "" : r.failed.length ? r.failed.map((f) => `${names.get(f.vmid) ?? `guest ${f.vmid} (gone)`}: ${f.error ?? "failed"}`).join("; ") : (r.status ?? ""));
  return (
    <DataTable
      label="Backup runs"
      rows={rows}
      rowKey={(r) => r.upid}
      to={(r) => `/tasks/${encodeURIComponent(r.upid)}`}
      columns={[
        {
          key: "what",
          label: "Run",
          className: "w-60",
          sort: what,
          render: (r) => (
            <span className="flex items-center gap-2.5">
              <StatusDot tone={r.ok === null ? "accent" : r.ok ? "ok" : "err"} status={word(r)} />
              <span className="truncate" title={what(r)}>{what(r)}</span>
            </span>
          ),
        },
        { key: "result", label: "Result", className: "w-24", sort: word, render: (r) => <span className={r.ok === false ? "text-err" : undefined}>{word(r)}</span> },
        { key: "start", label: "Started", className: "w-40", sort: (r) => r.starttime, render: (r) => <span className="num">{formatDateTime(r.starttime)}</span> },
        { key: "duration", label: "Duration", className: "w-28", align: "right", sort: (r) => (r.endtime ? r.endtime - r.starttime : undefined), render: (r) => (r.endtime ? formatDuration(r.endtime - r.starttime) : "–") },
        { key: "guests", label: "Guests", className: "w-28", align: "right", sort: (r) => r.guests, render: (r) => (r.guests === null ? "–" : r.failed.length ? `${r.guests}, ${r.failed.length} failed` : r.guests) },
        { key: "node", label: "Node", className: "w-28", sort: (r) => r.node, render: (r) => r.node },
        { key: "error", label: "Error", sort: error, render: (r) => <span className="text-err" title={error(r)}>{error(r)}</span> },
      ]}
    />
  );
}
