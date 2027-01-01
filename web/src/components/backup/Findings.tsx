import { Archive, ArchiveX, CircleCheck, Copy, HardDrive, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { type Coverage, type GuestFilter } from "../../lib/backups.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { Button, Card, Section } from "../ui/index.ts";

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

export function Findings({ c, onFilter }: { c: Coverage; onFilter: (f: GuestFilter) => void }) {
  const s = c.summary;
  const failingDisks = new Map<string, { name: string; problems: string[]; storages: Set<string> }>();
  for (const st of c.storages)
    for (const d of st.device?.disks ?? [])
      if (d.problems.length && st.backups > 0) {
        const e = failingDisks.get(d.devpath) ?? { name: d.devpath.replace(/^\/dev\//, ""), problems: d.problems, storages: new Set<string>() };
        e.storages.add(st.storage);
        failingDisks.set(d.devpath, e);
      }
  const lastJob = c.runs.find((r) => r.upid === c.failRun?.upid);
  const onNode = c.runs.some((r) => r.node !== lastJob?.node) ? ` on ${lastJob?.node}` : "";
  const items: ReactNode[] = [];
  if (s.onDegradedOnly)
    for (const d of failingDisks.values()) {
      items.push(
        <Finding key={`disk-${d.name}`} tone="err" icon={<HardDrive size={18} aria-hidden />} title={<>The only backups of <span className="num">{s.onDegradedOnly}</span> {s.onDegradedOnly === 1 ? "guest are" : "guests are"} on failing disk {d.name}</>}>
          {[...d.storages].join(", ")} {d.storages.size === 1 ? "is" : "are"} on {d.name}: {d.problems.join(", ")}. If it dies, these backups go with it. Add a backup storage on another disk and a job that writes there.
        </Finding>,
      );
    }
  if (lastJob) {
    items.push(
      <Finding
        key="streak"
        tone="err"
        icon={<TriangleAlert size={18} aria-hidden />}
        title={c.failStreak === 1 ? `The last backup job run${onNode} failed` : <>The last <span className="num">{c.failStreak}</span> backup job runs{onNode} failed</>}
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
