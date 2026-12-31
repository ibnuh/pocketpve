import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { AllowBackupSheet } from "./AllowBackupSheet.tsx";
import { BackupStorageTable } from "./CoverageTables.tsx";
import { cx } from "../../lib/cx.ts";
import { type Coverage, type StorageCoverage } from "../../lib/backups.ts";
import { formatBytes } from "../../lib/format.ts";
import { useDesk } from "../../lib/media.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { Button, Card, Gap, Meta, Section, StatusBadge } from "../ui/index.ts";

export function Storages({ c }: { c: Coverage }) {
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
