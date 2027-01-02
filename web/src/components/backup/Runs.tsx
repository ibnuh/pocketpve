import { Archive } from "lucide-react";
import { label, RunsTable } from "./CoverageTables.tsx";
import { type Coverage } from "../../lib/backups.ts";
import { formatDateTime, formatDuration } from "../../lib/format.ts";
import { useDesk } from "../../lib/media.ts";
import { Card, EmptyState, Gap, ListRow, Section, StatusDot } from "../ui/index.ts";

export function Runs({ c }: { c: Coverage }) {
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
