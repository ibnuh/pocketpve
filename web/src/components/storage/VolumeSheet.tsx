import { ArchiveRestore, Copy, ExternalLink, Lock, LockOpen, TestTube, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { pve } from "../../lib/api.ts";
import { resultLine, resultTone, useBackupTests } from "../../lib/backup-tests.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { isOciTemplate } from "../../lib/oci.ts";
import { GUEST_KIND, guestName, guestPath } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import {
  contentLabel,
  deleteBlock,
  deleteConfirmText,
  isDeletable,
  isProtected,
  parseBackupName,
  parseVolid,
  toNum,
  volumePath,
  volumePathBlock,
  volumeVmid,
} from "../../lib/storage-queries.ts";
import type { StorageVolume } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { toast } from "../../lib/toast.ts";
import { TestBackupSheet } from "../backup/TestBackup.tsx";
import type { TestTarget } from "../backup/TestSheet.tsx";
import { RestoreSheet } from "../guest/RestoreSheet.tsx";
import { backupGuestType } from "../guest/restore.ts";
import { BottomSheet, ConfirmSheet, KeyValue, SheetAction, StatusBadge } from "../ui/index.ts";

/** navigator.clipboard needs a secure context; the app is often opened over plain http
 *  on the LAN, so fall back to the old selection trick. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

export interface VolumeSheetProps {
  /** The LIVE row out of the content query; undefined closes the sheet. */
  volume: StorageVolume | undefined;
  node: string;
  storage: string;
  guests: GuestResource[] | undefined;
  onClose: () => void;
}

/** Details and actions for one volume. Delete exists only for backups, ISO images and
 *  container templates; guest disks are read-only here by design. */
export function VolumeSheet({ volume, node, storage, guests, onClose }: VolumeSheetProps) {
  const me = useSession();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<StorageVolume | undefined>();
  const [restore, setRestore] = useState<StorageVolume | undefined>();
  const [test, setTest] = useState<TestTarget | null>(null);
  const tests = useBackupTests().data;
  const lastRestore = useRef(restore);
  if (restore) lastRestore.current = restore;
  const r = restore ?? lastRestore.current;
  const restoreType = r ? backupGuestType(r) : undefined;
  const last = useRef<StorageVolume | undefined>(volume);
  if (volume) last.current = volume;
  const v = volume ?? last.current;
  const lastConfirm = useRef(confirm);
  if (confirm) lastConfirm.current = confirm;
  const c = confirm ?? lastConfirm.current;

  if (!v) return null;
  const { name } = parseVolid(v.volid);
  const vmid = volumeVmid(v);
  const guest = vmid !== undefined ? guests?.find((g) => g.vmid === vmid) : undefined;
  const backup = v.content === "backup" ? parseBackupName(name) : undefined;
  const locked = isProtected(v);
  const tested = tests?.results.find((x) => x.volid === v.volid);
  // A protected guest's volumes are guarded like the guest itself (the server refuses
  // deleting them or clearing their protection too); disable those actions up front.
  const serverBlock = mutationBlock(me, vmid) ?? volumePathBlock(v.volid);
  const deletable = isDeletable(v);
  const delBlock = deletable ? (serverBlock ?? deleteBlock(v)) : undefined;
  const used = toNum(v.used);
  const size = toNum(v.size);

  const toggleProtected = () => {
    onClose();
    void runTask(locked ? `Unprotect ${name}` : `Protect ${name}`, () =>
      pve.put(volumePath(node, storage, v.volid), { protected: !locked }),
    );
  };

  return (
    <>
      <BottomSheet
        pad="none"
        open={!!volume}
        onClose={onClose}
        title={contentLabel(v.content)}
        subtitle={<span className="num">{formatBytes(size)} on {storage}</span>}
      >
        <div className="px-gutter pb-3">
          <div className="rounded-control border border-line bg-surface-2 p-3">
            <div className="mb-1 text-2xs font-medium uppercase tracking-[0.08em] text-fg-3">Volume ID</div>
            <div tabIndex={-1} className="select-all break-all font-mono text-13 leading-snug">{v.volid}</div>
          </div>
          {(locked || v.verification?.state) && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {locked && <StatusBadge tone="accent" label="protected" />}
              {v.verification?.state && (
                <StatusBadge tone={v.verification.state === "ok" ? "ok" : "err"} label={`verify: ${v.verification.state}`} />
              )}
            </div>
          )}
        </div>
        {tested && (
          <p tabIndex={-1} data-testid="test-result" className={`num select-text px-gutter pb-3 text-13 leading-snug ${resultTone(tested)}`}>
            {resultLine(tested)}
          </p>
        )}
        <KeyValue
          className="border-y border-line"
          items={[
            vmid !== undefined && {
              label: "Guest",
              value: guest ? `${guestName(guest)} (${GUEST_KIND[guest.type].short} ${vmid})` : `${vmid} (no such guest)`,
              wrap: true,
            },
            { label: "Size", value: formatBytes(size) },
            used !== undefined && used !== size && { label: "Used", value: formatBytes(used) },
            { label: "Format", value: isOciTemplate(v) ? `${v.format ?? "tar"} (OCI image)` : v.format, mono: true },
            { label: "Created", value: formatDateTime(toNum(v.ctime)) },
            backup && { label: "Backup of", value: backup.guestType === "qemu" ? "Virtual machine" : "Container" },
            !!v.notes && { label: "Notes", value: v.notes, wrap: true },
            !!v.parent && { label: "Parent", value: v.parent, mono: true, wrap: true },
            !!v.encrypted && { label: "Encrypted", value: "yes" },
          ]}
        />
        <div className="pt-1">
          <SheetAction
            icon={<Copy size={18} aria-hidden />}
            label="Copy volume ID"
            onClick={() => {
              void copyText(v.volid).then((ok) =>
                toast(ok ? "Volume ID copied" : "Could not copy", { tone: ok ? "ok" : "error" }),
              );
            }}
          />
          {guest && (
            <SheetAction
              icon={<ExternalLink size={18} aria-hidden />}
              label={`Open ${guestName(guest)}`}
              description={`${GUEST_KIND[guest.type].short} ${guest.vmid}`}
              onClick={() => {
                onClose();
                void navigate(guestPath(guest));
              }}
            />
          )}
          {v.content === "backup" && backupGuestType(v) && (
            <SheetAction
              icon={<TestTube size={18} aria-hidden />}
              label="Test this backup"
              description={mutationBlock(me) ?? "Restore it to a temporary guest without network, start it, then delete it"}
              disabled={!!mutationBlock(me)}
              onClick={() => {
                onClose();
                setTest({ node, volid: v.volid });
              }}
            />
          )}
          {v.content === "backup" && backupGuestType(v) && (
            <SheetAction
              icon={<ArchiveRestore size={18} aria-hidden />}
              label="Restore…"
              description={mutationBlock(me) ?? "Replace the guest with this backup, or restore it as a new guest"}
              disabled={!!mutationBlock(me)}
              onClick={() => {
                onClose();
                setRestore(v);
              }}
            />
          )}
          {v.content === "backup" && (
            <SheetAction
              icon={locked ? <LockOpen size={18} aria-hidden /> : <Lock size={18} aria-hidden />}
              label={locked ? "Remove protection" : "Protect"}
              description={
                serverBlock ?? (locked ? "Allow pruning and deleting this backup again" : "Keep this backup: pruning and delete skip it")
              }
              disabled={!!serverBlock}
              onClick={toggleProtected}
            />
          )}
          {deletable ? (
            <SheetAction
              icon={<Trash2 size={18} aria-hidden />}
              tone="danger"
              label="Delete"
              description={delBlock ?? "Remove this file from the storage for good"}
              disabled={!!delBlock}
              onClick={() => {
                onClose();
                setConfirm(v);
              }}
            />
          ) : (
            (v.content === "images" || v.content === "rootdir") && (
              <p className="px-gutter pt-2 pb-1 text-13 leading-snug text-fg-3">
                This is a guest disk. Remove or move it from the guest's hardware settings, not from here.
              </p>
            )
          )}
        </div>
      </BottomSheet>

      {r && restoreType && (
        <RestoreSheet
          open={!!restore}
          onClose={() => setRestore(undefined)}
          node={node}
          backup={{ ...r, ctime: toNum(r.ctime) }}
          type={restoreType}
          sourceVmid={volumeVmid(r)}
        />
      )}

      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() =>
            runTask(`Delete ${parseVolid(c.volid).name}`, () => pve.del(volumePath(node, storage, c.volid)))
          }
          title={`Delete this ${contentLabel(c.content).toLowerCase()}?`}
          subject={parseVolid(c.volid).name}
          subjectDetail={`${formatBytes(toNum(c.size))} on ${storage}`}
          message={
            <>
              <span tabIndex={-1} className="select-text break-all font-mono text-13 text-fg">{c.volid}</span>
              <span className="mt-1.5 block">
                {c.content === "backup"
                  ? "The backup file is removed from the storage. It cannot be restored afterwards."
                  : "The file is removed from the storage. Guests that still reference it will fail to start with it attached."}
              </span>
            </>
          }
          confirmLabel="Delete"
          typeToConfirm={deleteConfirmText(c)}
          blocked={mutationBlock(me, volumeVmid(c)) ?? volumePathBlock(c.volid) ?? deleteBlock(c)}
        />
      )}
    </>
  );
}
