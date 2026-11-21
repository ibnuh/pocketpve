import { Archive } from "lucide-react";
import { useAlerts, type Alert } from "../../lib/alerts.ts";
import { Card, ListRow, Section, StatusDot } from "../ui/index.ts";

const isBackupAlert = (a: Alert) =>
  a.rule === "backupAge" || a.rule === "backupDegraded" || (a.rule === "taskFailed" && /^Backup/.test(a.title));

/** Home's way into the Backups screen, with the host's open backup alerts (from the alert
 *  list the shell already polls: no request of its own). */
export function BackupsHomeRow({ hostId }: { hostId: string | undefined }) {
  const alerts = useAlerts().data?.open.filter((a) => a.host === hostId && isBackupAlert(a));
  const n = alerts?.length ?? 0;
  const critical = alerts?.some((a) => a.severity === "critical");
  return (
    <Section>
      <Card pad="none">
        <ListRow
          leading={n ? <StatusDot tone={critical ? "err" : "warn"} status={critical ? "critical" : "warning"} /> : <Archive size={20} className="text-fg-2" aria-hidden />}
          title="Backups"
          subtitle={n ? <span className="num">{n === 1 ? alerts![0]!.title : `${n} backup alerts`}</span> : "Coverage, jobs and runs"}
          chevron
          to="/backups"
        />
      </Card>
    </Section>
  );
}
