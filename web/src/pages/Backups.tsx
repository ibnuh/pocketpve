import { useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveX, ChevronRight, CircleCheck, Copy, HardDrive, Lock, Plus, RotateCw, TestTube, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { AllowBackupSheet } from "../components/backup/AllowBackupSheet.tsx";
import { ago, BackupStorageTable, GuestCoverageTable, GuestMenu, guestState, kind, label, OrphanTable, RunsTable } from "../components/backup/CoverageTables.tsx";
import { DismissSheet } from "../components/backup/DismissSheet.tsx";
import { JobsList } from "../components/backup/JobsList.tsx";
import { TestBackupSheet } from "../components/backup/TestBackup.tsx";
import { TestsCard } from "../components/backup/TestsCard.tsx";
import type { TestTarget } from "../components/backup/TestSheet.tsx";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { useUrlParam } from "../components/node/url.ts";
import { cx } from "../lib/cx.ts";
import { app, errorMessage, pve } from "../lib/api.ts";
import { backupTestsQuery, resultLine, resultShort, resultTone, useBackupTests, type TestResult } from "../lib/backup-tests.ts";
import {
  coverageKey,
  coverageQuery,
  excludedReason,
  filterGuests,
  rereadCoverageAfter,
  setSkipped,
  useCoverage,
  type BackupVolume,
  type Coverage,
  type GuestCoverage,
  type GuestFilter,
  type StorageCoverage,
} from "../lib/backups.ts";
import { formatBytes, formatDateTime, formatDuration } from "../lib/format.ts";
import { rememberCount, rememberedCount } from "../lib/remembered.ts";
import type { PageReads } from "../lib/ahead.ts";
import { useDesk } from "../lib/media.ts";
import { mutationBlock, useSession } from "../lib/queries.ts";
import { toast } from "../lib/toast.ts";
import { volumePath } from "../lib/storage-queries.ts";
import { runTask } from "../lib/tasks.ts";
import { sameSession } from "../lib/host-memory.ts";
import {
  After,
  BottomSheet,
  Button,
  Card,
  Chip,
  ConfirmSheet,
  EmptyState,
  ErrorState,
  Freshness,
  Gap,
  IconButton,
  KeyValue,
  ListRow,
  Meta,
  Page,
  Section,
  Select,
  SkeletonRows,
  StatusBadge,
  StatusDot,
  Switch,
  Tabs,
} from "../components/ui/index.ts";

type Tab = "coverage" | "jobs" | "runs";
const TABS: Tab[] = ["coverage", "jobs", "runs"];
const DAYS = ["1", "2", "3", "7", "14"] as const;
type Days = (typeof DAYS)[number];

// ---------------------------------------------------------------------------------------
// What needs attention
// ---------------------------------------------------------------------------------------

/** One thing to do: the icon carries the severity, the text stays normal, the way there is on
 *  the right. */
function Finding({ tone, icon, title, children, action }: { tone: "warn" | "err" | "ok"; icon: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const color = tone === "err" ? "text-err" : tone === "warn" ? "text-warn" : "text-ok";
  return (
    <div className="flex items-start gap-3 px-gutter py-3 desk:items-center desk:py-1.5">
      <span className={`mt-0.5 shrink-0 desk:mt-0 ${color}`}>{icon}</span>
      <div className="min-w-0 flex-1 desk:flex desk:flex-wrap desk:items-baseline desk:gap-x-3 desk:py-1">
        <div className="text-15 font-medium leading-snug desk:text-14">
          <span className="sr-only">{tone === "err" ? "Critical: " : tone === "warn" ? "Warning: " : ""}</span>
          {title}
        </div>
        {children && <div className="mt-0.5 break-words text-13 leading-snug text-fg-2">{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

function Findings({ c, onFilter }: { c: Coverage; onFilter: (f: GuestFilter) => void }) {
  const s = c.summary;
  const failingDisks = new Map<string, { name: string; problems: string[]; storages: Set<string> }>();
  for (const st of c.storages)
    for (const d of st.device?.disks ?? [])
      if (d.problems.length && st.backups > 0) {
        const e = failingDisks.get(d.devpath) ?? { name: d.devpath.replace(/^\/dev\//, ""), problems: d.problems, storages: new Set<string>() };
        e.storages.add(st.storage);
        failingDisks.set(d.devpath, e);
      }
  const lastJob = c.runs.find((r) => r.vmid === null && r.ok !== null);
  const items: ReactNode[] = [];
  if (s.onDegradedOnly)
    for (const d of failingDisks.values()) {
      items.push(
        <Finding key={`disk-${d.name}`} tone="err" icon={<HardDrive size={18} aria-hidden />} title={<>The only backups of <span className="num">{s.onDegradedOnly}</span> {s.onDegradedOnly === 1 ? "guest are" : "guests are"} on failing disk {d.name}</>}>
          {[...d.storages].join(", ")} {d.storages.size === 1 ? "is" : "are"} on {d.name}: {d.problems.join(", ")}. If it dies, these backups go with it. Add a backup storage on another disk and a job that writes there.
        </Finding>,
      );
    }
  if (c.failStreak > 0 && lastJob) {
    items.push(
      <Finding
        key="streak"
        tone="err"
        icon={<TriangleAlert size={18} aria-hidden />}
        title={c.failStreak === 1 ? "The last backup job run failed" : <>The last <span className="num">{c.failStreak}</span> backup job runs failed</>}
        action={
          <Button size="sm" variant="secondary" to={`/tasks/${encodeURIComponent(lastJob.upid)}`}>
            Open the log
          </Button>
        }
      >
        {lastJob.failed.length
          ? `Last run (${formatDateTime(lastJob.starttime)}): ${lastJob.failed.map((f) => `${f.vmid}: ${f.error ?? "failed"}`).join("; ")}`
          : `Last run ${formatDateTime(lastJob.starttime)}: ${lastJob.status ?? "failed"}`}
      </Finding>,
    );
  }
  if (s.stale) {
    items.push(
      <Finding key="stale" tone="warn" icon={<ArchiveX size={18} aria-hidden />} title={<><span className="num">{s.stale}</span> {s.stale === 1 ? "guest has" : "guests have"} no backup from the last {c.staleDays} {c.staleDays === 1 ? "day" : "days"}</>} action={<Button size="sm" variant="secondary" onClick={() => onFilter("stale")}>Show them</Button>} />,
    );
  }
  if (s.unknown) {
    items.push(
      <Finding key="unknown" tone="warn" icon={<ArchiveX size={18} aria-hidden />} title={<><span className="num">{s.unknown}</span> {s.unknown === 1 ? "guest is" : "guests are"} on an offline node: backups there could not be read</>} action={<Button size="sm" variant="secondary" onClick={() => onFilter("attention")}>Show them</Button>} />,
    );
  }
  if (c.unreadPools.length) {
    items.push(
      <Finding key="pools" tone="warn" icon={<TriangleAlert size={18} aria-hidden />} title={<>{c.unreadPools.length === 1 ? "Pool" : "Pools"} {c.unreadPools.join(", ")} could not be read</>}>
        Which guests its backup job selects is not known.
      </Finding>,
    );
  }
  if (s.noJob) {
    items.push(
      <Finding key="nojob" tone="warn" icon={<ArchiveX size={18} aria-hidden />} title={<><span className="num">{s.noJob}</span> {s.noJob === 1 ? "guest is" : "guests are"} not in any backup job</>} action={<Button size="sm" variant="secondary" onClick={() => onFilter("nojob")}>Show them</Button>} />,
    );
  }
  if (s.singleCopy && s.singleCopy !== s.onDegradedOnly) {
    items.push(
      <Finding key="single" tone="warn" icon={<Copy size={18} aria-hidden />} title={<><span className="num">{s.singleCopy}</span> {s.singleCopy === 1 ? "guest has" : "guests have"} backups in one place only</>} action={<Button size="sm" variant="secondary" onClick={() => onFilter("single")}>Show them</Button>}>
        A second copy on another disk survives losing this one.
      </Finding>,
    );
  }
  if (s.orphans) {
    items.push(
      <Finding key="orphans" tone="warn" icon={<Archive size={18} aria-hidden />} title={<>Backups of <span className="num">{s.orphans}</span> deleted {s.orphans === 1 ? "guest" : "guests"} ({formatBytes(s.orphanBytes)})</>}>
        Listed below under Orphaned backups. Keep them if you may need them; delete them to free the space.
      </Finding>,
    );
  }
  if (!items.length && c.guests.some((g) => g.unread))
    items.push(<Finding key="unread" tone="warn" icon={<TriangleAlert size={18} aria-hidden />} title="Backups on an offline node could not be read" />);
  if (!items.length)
    items.push(<Finding key="ok" tone="ok" icon={<CircleCheck size={18} aria-hidden />} title={`Every ${s.skipped ? "other " : ""}guest has a recent backup, in a job, in more than one place`} />);
  return (
    <Section title="Needs attention">
      <Card pad="none">
        {items}
      </Card>
      {!c.complete && <p className="mt-2 text-13 leading-snug text-warn">A backup storage could not be read: ages and copies may look worse than they are.</p>}
      {c.deviceNote && <p className="mt-2 text-13 leading-snug text-fg-2">{c.deviceNote} Failing-disk warnings are skipped.</p>}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------------------

function GuestSheet({ g, onClose, c, tested, onTest }: { g: GuestCoverage | null; onClose: () => void; c: Coverage; tested: TestResult | undefined; onTest: (t: TestTarget) => void }) {
  const me = useSession();
  const client = useQueryClient();
  const [saving, setSaving] = useState(false);
  const skip = async (on: boolean) => {
    if (!g) return;
    setSaving(true);
    try {
      await setSkipped(client, [g], on);
    } catch (e) {
      toast("Could not save", { tone: "error", detail: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };
  if (!g) return <BottomSheet open={false} onClose={onClose} desktopMode="drawer" />;
  const failing = g.storages.flatMap((s) => {
    const disks = c.storages.filter((x) => x.storage === s).flatMap((x) => x.device?.disks ?? []);
    return [...new Set(disks.filter((d) => d.problems.length).map((d) => `${d.devpath.replace(/^\/dev\//, "")} (${s})`))];
  });
  return (
    <BottomSheet open onClose={onClose} title={label(g)} subtitle={`${kind(g)} on ${g.node}`} pad="none" desktopMode="drawer">
      <KeyValue
        className="border-y border-line"
        items={[
          { label: "Last backup", value: g.last ? `${formatDateTime(g.last.at)} (${ago(g.last.at)})` : g.unknown ? "Not known" : "None found" },
          g.unread && { label: "Not read", value: `Storage on ${g.node}, which is offline`, wrap: true },
          g.last && { label: "Size", value: formatBytes(g.last.size) },
          { label: "Backups", value: g.count ? <Meta items={[g.count, formatBytes(g.bytes)]} /> : g.unread ? "Not known" : "0" },
          { label: "Where", value: g.storages.join(", ") || "–", wrap: true },
          { label: "Copies", value: g.unread ? (g.copies ? `at least ${g.copies}` : "not known") : g.copies === 0 ? "none" : g.copies === 1 ? "one place only" : `${g.copies} places` },
          failing.length > 0 && { label: "Failing disk", value: failing.join(", ") },
          { label: "Jobs", value: g.jobs.length ? g.jobs.join(", ") : g.template ? "template" : g.jobUnknown ? "not known" : "none", mono: g.jobs.length > 0 },
          g.excludedBy.length > 0 && { label: "Excluded by", value: g.excludedBy.join(", "), mono: true },
          g.lastAttempt && {
            label: "Last attempt",
            value: (
              <Link to={`/tasks/${encodeURIComponent(g.lastAttempt.upid)}`} className="tap-area inline-block text-accent">
                {g.lastAttempt.ok ? "OK" : `Failed: ${g.lastAttempt.error ?? ""}`}<Gap />{ago(g.lastAttempt.at)}
              </Link>
            ),
            wrap: true,
          },
        ]}
      />
      {tested && (
        <p tabIndex={-1} data-testid="test-result" className={`num select-text px-gutter pt-3 text-13 leading-snug ${resultTone(tested)}`}>
          {resultLine(tested)}
          {g.last && tested.volid !== g.last.volid ? " (an older backup)" : ""}
        </p>
      )}
      {g.excludedVolumes.length > 0 && (
        <div className="px-gutter pt-4">
          <div className="mb-1.5 text-13 font-medium text-fg-2">Not in its backups</div>
          <ul className="space-y-1.5 text-13 leading-snug">
            {g.excludedVolumes.map((v) => (
              <li key={v.id}>
                <span className="font-mono">{v.id.split(":")[1] ?? v.id}</span> <span tabIndex={-1} className="select-text font-mono text-fg-2">{v.name}</span>
                <span className="text-warn"><Gap />{excludedReason(v.reason)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!g.template && (
        <Switch
          className="px-gutter pt-3"
          label="No backup needed"
          description="Stops backup warnings for this guest"
          checked={g.skipped}
          disabled={saving}
          onChange={(on) => void skip(on)}
        />
      )}
      <div className="space-y-2 px-gutter py-4">
        {g.last && (
          <Button
            full
            variant="primary"
            icon={<TestTube size={18} aria-hidden />}
            disabled={!!mutationBlock(me)}
            onClick={() => {
              onClose();
              onTest({ node: g.last!.node, volid: g.last!.volid });
            }}
          >
            Test newest backup
          </Button>
        )}
        {g.last && mutationBlock(me) && <p className="text-13 text-fg-2">{mutationBlock(me)}</p>}
        <Button full variant="secondary" to={`/guests/${g.type}/${g.vmid}?tab=backups`}>
          Backups of {label(g)}
        </Button>
      </div>
    </BottomSheet>
  );
}

function GuestRows({ c, filter, setFilter, limit }: { c: Coverage; filter: GuestFilter; setFilter: (f: GuestFilter) => void; limit: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null);
  // "Show them" picks a chip that may be scrolled out of the strip on a phone.
  useEffect(() => {
    const el = strip.current;
    const chip = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && chip && el.scrollWidth > el.clientWidth) el.scrollTo?.({ left: chip.offsetLeft - (el.clientWidth - chip.offsetWidth) / 2 });
  }, [filter]);
  const [opened, setOpen] = useState<GuestCoverage | null>(null);
  const [menu, setMenu] = useState<GuestCoverage | null>(null);
  const desk = useDesk();
  const [dismiss, setDismiss] = useState(false);
  // As it is now: the sheet can change it.
  const open = opened && (c.guests.find((g) => g.vmid === opened.vmid && g.type === opened.type) ?? opened);
  const [test, setTest] = useState<TestTarget | null>(null);
  const tests = useBackupTests();
  const results = tests.data?.results;
  // A test result adds a line to its guest's row: the rows wait for them, or they would move.
  // Not on a first visit, nor where there were none last time: the rows are worth more then.
  const known = !tests.isPending || rememberedCount("testResults", 0) === 0;
  const resultCount = results?.length;
  useEffect(() => {
    if (resultCount !== undefined) rememberCount("testResults", resultCount);
  }, [resultCount]);
  const testOf = (g: Pick<GuestCoverage, "type" | "vmid">) => results?.find((r) => r.vmid === g.vmid && r.type === g.type);
  const list = filterGuests(c.guests, filter);
  const counts = {
    attention: filterGuests(c.guests, "attention").length,
    stale: c.summary.stale,
    nojob: c.summary.noJob,
    single: filterGuests(c.guests, "single").length,
  };
  const testNewest = (g: GuestCoverage) => g.last && setTest({ node: g.last.node, volid: g.last.volid });

  return (
    <Section title="Guests" action={limit}>
      <div ref={strip} className="no-scrollbar relative -mx-gutter mb-2.5 flex gap-1.5 overflow-x-auto px-gutter py-1">
        <Chip selected={filter === "all"} onClick={() => setFilter("all")} count={c.guests.length}>
          All
        </Chip>
        <Chip selected={filter === "attention"} onClick={() => setFilter("attention")} count={counts.attention}>
          Attention
        </Chip>
        <Chip selected={filter === "stale"} onClick={() => setFilter("stale")} count={counts.stale}>
          Old or none
        </Chip>
        <Chip selected={filter === "nojob"} onClick={() => setFilter("nojob")} count={counts.nojob}>
          No job
        </Chip>
        <Chip selected={filter === "single"} onClick={() => setFilter("single")} count={counts.single}>
          One copy
        </Chip>
        {(c.summary.skipped > 0 || filter === "skipped") && (
          <Chip selected={filter === "skipped"} onClick={() => setFilter("skipped")} count={c.summary.skipped}>
            No backup needed
          </Chip>
        )}
      </div>
      {filter === "nojob" && list.length > 0 && (
        <Button size="sm" className="mb-2.5" onClick={() => setDismiss(true)}>
          Dismiss
        </Button>
      )}
      {dismiss && <DismissSheet guests={list} onClose={() => setDismiss(false)} />}
      {desk && (!known || list.length > 0) ? (
        <GuestCoverageTable rows={known ? list : undefined} testOf={testOf} onOpen={setOpen} onMenu={setMenu} onTest={testNewest} />
      ) : (
      <Card pad="none">
        {!known ? (
          <SkeletonRows count={list.length} />
        ) : list.length === 0 ? (
          <EmptyState icon={<CircleCheck size={22} aria-hidden />} title="Nothing here" description="No guest matches this filter." />
        ) : (
          list.map((g) => {
            const tested = testOf(g);
            const { tone, flags, word } = guestState(g, tested);
            const oneCopy = g.singleCopy && !g.onDegradedOnly;
            return (
              <ListRow
                key={g.vmid}
                leading={<StatusDot tone={tone} status={word} />}
                title={label(g)}
                subtitle={
                  <span className="num">
                    <span className="block truncate">
                      <Meta items={[kind(g), ...(g.last ? [ago(g.last.at), oneCopy && "1 copy", g.last.storage] : [g.unknown ? "backups not read" : !g.skipped && "no backup"])]} />
                    </span>
                    {tested ? <span className={`block truncate ${resultTone(tested)}`}>{resultShort(tested)}</span> : null}
                    {g.skipped ? <span className="block truncate">no backup needed</span> : null}
                    {flags.length ? <span className={`block truncate ${tone === "err" ? "text-err" : "text-warn"}`}>{flags.join(" · ")}</span> : null}
                  </span>
                }
                chevron
                onClick={() => setOpen(g)}
              />
            );
          })
        )}
      </Card>
      )}
      {desk && <GuestMenu g={menu} onClose={() => setMenu(null)} onOpen={setOpen} onTest={testNewest} />}
      <GuestSheet g={open} onClose={() => setOpen(null)} c={c} tested={open ? testOf(open) : undefined} onTest={setTest} />
      <TestBackupSheet target={test} onClose={() => setTest(null)} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Orphans
// ---------------------------------------------------------------------------------------

function Orphans({ c }: { c: Coverage }) {
  const me = useSession();
  const client = useQueryClient();
  const [open, setOpen] = useState<Coverage["orphans"][number] | null>(null);
  const [del, setDel] = useState<BackupVolume[] | null>(null);
  const desk = useDesk();
  if (!c.orphans.length) return null;
  // A protected guest's backups are guarded like the guest, gone or not.
  const blockOf = (vmid: number | undefined) => mutationBlock(me, vmid);
  const block = blockOf(open?.vmid);
  const removable = (open?.volumes ?? []).filter((v) => !v.protected);
  return (
    <Section title="Orphaned backups">
      {desk ? (
        <OrphanTable rows={c.orphans} blockOf={blockOf} onOpen={setOpen} onDelete={setDel} />
      ) : (
      <Card pad="none">
        {c.orphans.map((o) => {
          const prot = o.volumes.filter((v) => v.protected).length;
          return (
            <ListRow
              key={o.vmid}
              leading={<Archive size={18} className="text-fg-2" aria-hidden />}
              title={<span className="num">Guest {o.vmid}</span>}
              subtitle={
                <span className="num">
                  {o.volumes.length} {o.volumes.length === 1 ? "backup" : "backups"}<Gap />{formatBytes(o.bytes)}<Gap />newest {formatDateTime(o.last)}
                  {prot ? <><Gap />{prot} protected</> : null}
                </span>
              }
              chevron
              onClick={() => setOpen(o)}
            />
          );
        })}
      </Card>
      )}
      <p className="mt-2 text-13 leading-snug text-fg-2">Backups of guests that no longer exist. Restore one from the storage's content list, or delete them.</p>
      <BottomSheet open={!!open} onClose={() => setOpen(null)} title={open ? `Guest ${open.vmid}` : ""} subtitle="No longer exists" pad="none" desktopMode="drawer">
        {open && (
          <>
            <div>
              {open.volumes.map((v) => (
                <ListRow
                  key={v.volid}
                  leading={v.protected ? <Lock size={16} className="text-fg-2" aria-label="protected" /> : <Archive size={16} className="text-fg-2" aria-hidden />}
                  title={<span className="num">{formatDateTime(v.ctime)}</span>}
                  subtitle={
                    <span className="num">
                      {v.storage}<Gap />{formatBytes(v.size)}
                      {v.notes ? <><Gap />{v.notes}</> : null}
                      {v.protected ? <><Gap />protected</> : null}
                    </span>
                  }
                  action={
                    v.protected ? undefined : (
                      <IconButton
                        label={`Delete backup of ${formatDateTime(v.ctime)}`}
                        icon={<Trash2 size={18} aria-hidden />}
                        disabled={!!block}
                        onClick={() => {
                          setOpen(null);
                          setDel([v]);
                        }}
                      />
                    )
                  }
                />
              ))}
            </div>
            <div className="space-y-2 px-gutter py-4">
              {open.volumes.some((v) => v.protected) && (
                <p className="text-13 leading-snug text-fg-2">Protected backups cannot be deleted here; remove the protection on the storage's content list first.</p>
              )}
              {removable.length > 1 && (
                <Button
                  full
                  variant="danger-soft"
                  icon={<Trash2 size={18} aria-hidden />}
                  disabled={!!block}
                  onClick={() => {
                    setOpen(null);
                    setDel(removable);
                  }}
                >
                  Delete {removable.length} unprotected backups
                </Button>
              )}
              {block && <p className="text-13 text-fg-2">{block}</p>}
            </div>
          </>
        )}
      </BottomSheet>
      <ConfirmSheet
        open={!!del}
        onClose={() => setDel(null)}
        title={del && del.length > 1 ? `Delete ${del.length} backups?` : "Delete this backup?"}
        subject={del ? `Guest ${del[0]?.vmid}` : ""}
        subjectDetail={del ? (del.length === 1 ? `${formatDateTime(del[0]!.ctime)} on ${del[0]!.storage}` : `${formatBytes(del.reduce((s, v) => s + v.size, 0))} on ${[...new Set(del.map((v) => v.storage))].join(", ")}`) : undefined}
        message="The guest no longer exists, so this may be the last copy of it. This cannot be undone."
        confirmLabel={del && del.length > 1 ? `Delete ${del.length} backups` : "Delete backup"}
        typeToConfirm={del ? String(del[0]?.vmid) : undefined}
        blocked={blockOf(del?.[0]?.vmid ?? undefined)}
        onConfirm={async () => {
          const results: unknown[] = [];
          for (const v of del ?? []) results.push(await runTask(`Delete backup of guest ${v.vmid}`, () => pve.del(volumePath(v.node, v.storage, v.volid))));
          void rereadCoverageAfter(client, results);
        }}
      />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Storages
// ---------------------------------------------------------------------------------------

function Storages({ c }: { c: Coverage }) {
  const me = useSession();
  const [allow, setAllow] = useState<StorageCoverage | null>(null);
  const block = mutationBlock(me);
  const desk = useDesk();
  const shown = c.storages.filter((s) => s.allowsBackup || ["dir", "nfs", "cifs", "cephfs"].includes(s.type));
  const several = new Set(c.storages.map((s) => s.node)).size > 1;
  return (
    <Section title="Backup storages">
      {desk ? (
        <BackupStorageTable rows={shown} several={several} block={block} onAllow={setAllow} />
      ) : (
      <Card pad="none">
        {shown.map((s) => {
          const bad = s.device?.disks.filter((d) => d.problems.length) ?? [];
          const disk = s.device ? s.device.disks.map((d) => d.devpath.replace(/^\/dev\//, "")).join(" + ") : null;
          return (
            <div key={`${s.node}/${s.storage}`} className="pressable relative px-gutter py-3">
              <div className="flex items-center gap-2">
                <Link to={`/storage/${encodeURIComponent(s.storage)}`} className="min-w-0 text-15 font-medium before:absolute before:inset-0">
                  <span className="block truncate">{s.storage}</span>
                </Link>
                {several && <span className="text-13 text-fg-3">{s.node}</span>}
                {(s.degraded || !s.allowsBackup) && (
                  <span className="ml-auto shrink-0">
                    {s.allowsBackup ? <StatusBadge tone="err" label="failing disk" /> : <StatusBadge tone="off" label="no backups allowed" />}
                  </span>
                )}
                <ChevronRight size={18} className={cx("-mr-1 shrink-0 text-fg-3", !s.degraded && s.allowsBackup && "ml-auto")} aria-hidden />
              </div>
              <p className="num mt-1 text-13 leading-snug text-fg-2">
                {!s.allowsBackup ? `Holds ${s.content.join(", ") || "nothing"}` : !s.readable ? "backups not read" : <Meta items={[`${s.backups} ${s.backups === 1 ? "backup" : "backups"}`, formatBytes(s.bytes)]} />}
                {disk ? ` · disk ${disk}` : s.shared ? " · shared" : " · disk unknown"}
                {s.sameDeviceAs.length ? <><Gap />same disk as {s.sameDeviceAs.join(", ")}</> : null}
              </p>
              {bad.length > 0 && <p tabIndex={-1} className="relative mt-1 select-text text-13 leading-snug text-err">{bad.map((d) => `${d.devpath.replace(/^\/dev\//, "")}: ${d.problems.join(", ")}`).join("; ")}</p>}
              {!s.allowsBackup && (
                <>
                  <p className="mt-1 text-13 leading-snug text-fg-2">
                    Backups cannot be written here until <span className="font-mono">backup</span> is one of its content types.
                    {s.sameDeviceAs.length ? ` It shares a disk with ${s.sameDeviceAs.join(", ")}, so it would not be a second copy.` : ""}
                  </p>
                  <Button className="relative mt-2" size="sm" variant="secondary" disabled={!!block} onClick={() => setAllow(s)}>
                    Allow backups on {s.storage}
                  </Button>
                </>
              )}
            </div>
          );
        })}
      </Card>
      )}
      {allow && (
        <AllowBackupSheet
          open
          onClose={() => setAllow(null)}
          storage={allow.storage}
          sameDiskAs={allow.sameDeviceAs}
          {...(allow.degraded ? { failingDisk: allow.device?.disks.find((d) => d.problems.length)?.devpath.replace(/^\/dev\//, "") ?? "" } : {})}
        />
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------

function Runs({ c }: { c: Coverage }) {
  const desk = useDesk();
  if (!c.runs.length)
    return (
      <Card>
        <EmptyState icon={<Archive size={22} aria-hidden />} title="No recent backup runs" />
      </Card>
    );
  const names = new Map(c.guests.map((g) => [g.vmid, label(g)]));
  if (desk) return <RunsTable rows={c.runs} names={names} />;
  return (
    <Section title="Recent backup runs">
      <Card pad="none">
        {c.runs.map((r) => {
          const tone = r.ok === null ? "accent" : r.ok ? "ok" : "err";
          const what = r.vmid === null ? "Backup job" : `Backup of ${names.get(r.vmid) ?? `guest ${r.vmid}`}`;
          return (
            <ListRow
              key={r.upid}
              align="start"
              leading={<StatusDot tone={tone} status={r.ok === null ? "running" : r.ok ? "ok" : "failed"} className="mt-1" />}
              title={what}
              subtitle={
                <span className="num">
                  <span className="block truncate">
                    {formatDateTime(r.starttime)}<Gap />{r.node}
                    <Gap />
                    {r.endtime ? formatDuration(r.endtime - r.starttime) : "running"}
                  </span>
                  {r.guests !== null && (
                    <span className="block truncate">
                      {r.guests} {r.guests === 1 ? "guest" : "guests"}
                      {r.failed.length ? `, ${r.failed.length} failed` : ""}
                    </span>
                  )}
                  {r.ok === false && (
                    <span className="block whitespace-normal text-err">
                      {r.failed.length ? r.failed.map((f) => `${names.get(f.vmid) ?? `guest ${f.vmid} (gone)`}: ${f.error ?? "failed"}`).join("; ") : r.status}
                    </span>
                  )}
                </span>
              }
              chevron
              to={`/tasks/${encodeURIComponent(r.upid)}`}
            />
          );
        })}
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------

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
              requestAnimationFrame(() => document.getElementById("backup-guests")?.scrollIntoView({ behavior: "smooth", block: "start" }));
            }}
          />
          <div id="backup-guests" className="scroll-mt-28">
            <GuestRows
              c={c}
              filter={filter}
              setFilter={setFilter}
              limit={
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
