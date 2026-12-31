import { useQueryClient } from "@tanstack/react-query";
import { Archive, Lock, Trash2 } from "lucide-react";
import { useState } from "react";
import { OrphanTable } from "./CoverageTables.tsx";
import { pve } from "../../lib/api.ts";
import { rereadCoverageAfter, type BackupVolume, type Coverage } from "../../lib/backups.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { useDesk } from "../../lib/media.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { volumePath } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, ConfirmSheet, Gap, IconButton, ListRow, Section } from "../ui/index.ts";

export function Orphans({ c }: { c: Coverage }) {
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
