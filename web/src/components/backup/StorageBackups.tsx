import { Archive } from "lucide-react";
import { useState } from "react";
import { useCoverage } from "../../lib/backups.ts";
import { mutationBlock, useNodeName, useSession } from "../../lib/queries.ts";
import { Button, Card, ListRow, Section } from "../ui/index.ts";
import { AllowBackupSheet } from "./AllowBackupSheet.tsx";

/** On a storage's page: its backups and the way to the coverage screen, or, when it does not
 *  allow backups, why and the offer to allow them. Directory-like storages only. */
export function StorageBackups({ storage, type, content }: { storage: string; type: string | undefined; content: string | undefined }) {
  const me = useSession();
  const allows = (content ?? "").split(",").includes("backup");
  const cov = useCoverage(2).data;
  const node = useNodeName();
  // A storage of the same name on another node is another storage.
  const st = cov?.storages.find((s) => s.storage === storage && (s.shared || s.node === node));
  const [allow, setAllow] = useState(false);
  if (!allows && !["dir", "nfs", "cifs", "cephfs"].includes(type ?? "")) return null;
  const failing = st?.device?.disks.find((d) => d.problems.length);
  return (
    <Section title="Backups">
      <Card pad="none">
        {allows ? (
          <ListRow
            leading={<Archive size={20} className="text-fg-2" aria-hidden />}
            title={st?.readable ? <span className="num">{st.backups} {st.backups === 1 ? "backup" : "backups"}</span> : "Backups"}
            subtitle={
              failing
                ? <span className="text-err">Disk {failing.devpath.replace(/^\/dev\//, "")}: {failing.problems.join(", ")}</span>
                : st?.sameDeviceAs.length
                  ? `Same disk as ${st.sameDeviceAs.join(", ")}`
                  : st && !st.readable
                    ? "Its backups could not be read"
                    : "Coverage of every guest, jobs and runs"
            }
            chevron
            to="/backups"
          />
        ) : (
          <div className="px-gutter py-3">
            <p className="text-13 leading-snug text-fg-2">
              {storage} does not allow backups: <span className="font-mono">backup</span> is not one of its content types, so no job
              or one-off backup can write here.
              {st?.sameDeviceAs.length ? ` It is on the same disk as ${st.sameDeviceAs.join(", ")}, so backups here would not be a second copy.` : ""}
            </p>
            <Button className="mt-2" size="sm" variant="secondary" disabled={!!mutationBlock(me)} onClick={() => setAllow(true)}>
              Allow backups on {storage}
            </Button>
          </div>
        )}
      </Card>
      {allow && (
        <AllowBackupSheet
          open
          onClose={() => setAllow(false)}
          storage={storage}
          sameDiskAs={st?.sameDeviceAs ?? []}
          {...(failing ? { failingDisk: failing.devpath.replace(/^\/dev\//, "") } : {})}
        />
      )}
    </Section>
  );
}
