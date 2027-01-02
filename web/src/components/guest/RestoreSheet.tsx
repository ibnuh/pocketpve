import { Power } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { useBackupConfig, useGuestConfig, useNextVmid } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning, runPowerAction } from "../../lib/guests.ts";
import type { GuestType } from "../../lib/pve-types.ts";
import { useOnOpen, useLast } from "../../lib/hooks.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { isProtected, parseVolid, toNum, useNodeStorages } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, ConfirmSheet, Gap, KeyValue, Segmented, Select, SheetFooter, Skeleton, Switch, TextField } from "../ui/index.ts";
import { dnsNameError, storagesFor } from "./create.ts";
import { parseDisk } from "./parse.ts";
import {
  defaultStorage,
  describeCpu,
  diskContent,
  fitsStorage,
  parseBackupConfig,
  restoreBody,
  restoreFormBlock,
  restoreNeed,
  suggestVmid,
  vmidError,
} from "./restore.ts";
import type { RestoreMode } from "./restore.ts";
import { Notice } from "./shared.tsx";

/** The backup to restore: a row of the Backups tab or of a storage's content. */
export interface RestoreBackup {
  volid: string;
  ctime?: number | string | undefined;
  size?: number | string | undefined;
  format?: string | undefined;
  notes?: string | undefined;
  protected?: 0 | 1 | boolean | undefined;
}

export interface RestoreSheetProps {
  open: boolean;
  onClose: () => void;
  /** Node whose storage holds the backup; the guest is restored there. */
  node: string;
  backup: RestoreBackup | undefined;
  type: GuestType;
  /** The VMID the backup was taken of. */
  sourceVmid: number | undefined;
}

/** Same-storage "keep the storages from the backup" choice for VMs. */
const FROM_BACKUP = "";

/**
 * Restore a vzdump backup, either over the guest it came from (stopped first; the current
 * disks are destroyed, so a type-to-confirm step follows) or as a new guest with its own
 * VMID, storage, name and fresh MAC addresses. The request goes through runTask, so the
 * restore task shows in the pill; the server refuses restoring over a protected guest and
 * everything in read-only mode, and the form says so up front.
 */
export function RestoreSheet({ open, onClose, node, backup, type, sourceVmid }: RestoreSheetProps) {
  const me = useSession();
  const guests = useGuests();
  // Keep the last backup while the sheet animates out.
  const b = useLast(backup);

  const used = useMemo(() => (guests.data ?? []).map((g) => g.vmid), [guests.data]);
  const sameId = sourceVmid !== undefined ? guests.data?.find((g) => g.vmid === sourceVmid) : undefined;
  // Replace only the guest the backup came from, on this node and of the same kind.
  const existing = sameId && sameId.type === type && sameId.node === node ? sameId : undefined;
  const kind = GUEST_KIND[type];

  const [mode, setMode] = useState<RestoreMode>("replace");
  const [vmidText, setVmidText] = useState("");
  const [vmidTouched, setVmidTouched] = useState(false);
  const [storage, setStorage] = useState("");
  const [storageTouched, setStorageTouched] = useState(false);
  const [name, setName] = useState("");
  const [start, setStart] = useState(false);
  const [unique, setUnique] = useState(true);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirm, setConfirm] = useState(false);

  const effMode: RestoreMode = existing ? mode : "new";
  const config = useBackupConfig(node, b?.volid, open);
  const summary = useMemo(() => (config.data !== undefined ? parseBackupConfig(config.data, type) : undefined), [config.data, type]);
  const nextId = useNextVmid(open && effMode === "new");
  const storagesQ = useNodeStorages(open ? node : undefined);
  const targets = storagesFor(storagesQ.data, diskContent(type));
  const current = useGuestConfig(open && existing ? existing : undefined);
  const currentRootfs = existing && type === "lxc" ? parseDisk("rootfs", current.data?.rootfs).storage : undefined;
  const backupFirstStorage = summary?.disks[0]?.storage;

  // Reset when the sheet opens; the defaults that arrive later fill in until touched.
  useOnOpen(open, () => {
    // A protected guest can only be restored as a new one: start there.
    setMode(existing && !mutationBlock(me, existing.vmid) ? "replace" : "new");
    setVmidText("");
    setVmidTouched(false);
    setStorage("");
    setStorageTouched(false);
    setName("");
    setStart(false);
    setUnique(true);
    setBusy(false);
    setStopping(false);
    setError(undefined);
    setConfirm(false);
  });

  const suggested = suggestVmid(sourceVmid, used, nextId.data);
  useEffect(() => {
    if (open && !vmidTouched && suggested !== undefined) setVmidText(String(suggested));
  }, [open, vmidTouched, suggested]);

  // A CT always names its storage (PVE would pick `local` otherwise): the one its rootfs is
  // on now when replacing, else the one in the backup. A VM keeps the backup's storages
  // unless one is picked.
  const storageDefault =
    type === "qemu"
      ? FROM_BACKUP
      : defaultStorage(targets, effMode === "replace" ? currentRootfs : undefined, backupFirstStorage);
  const replaceWaits = type === "lxc" && effMode === "replace" && !!existing && current.data === undefined && !current.isError;
  useEffect(() => {
    if (open && !storageTouched) setStorage(storageDefault);
  }, [open, storageTouched, storageDefault]);
  // Switching mode re-derives the default storage (it differs for a CT).
  const pickMode = (m: RestoreMode) => {
    setMode(m);
    setStorageTouched(false);
    setError(undefined);
  };

  // The shutdown button stays busy until the shared poll reports the guest stopped.
  const existingRunning = !!existing && isRunning(existing);
  useEffect(() => {
    if (!existingRunning) setStopping(false);
  }, [existingRunning]);

  if (!b) return null;

  const vmid = effMode === "replace" ? existing?.vmid : /^\d+$/.test(vmidText.trim()) ? Number(vmidText.trim()) : undefined;
  const vErr = effMode === "new" ? vmidError(vmidText, used) : undefined;
  const nErr = effMode === "new" ? dnsNameError(name, false) : undefined;
  // Read-only blocks everything; a protected TARGET blocks too. The source guest being
  // protected does not matter for a new VMID: only the archive names it.
  const block = mutationBlock(me, effMode === "replace" ? existing?.vmid : vErr ? undefined : vmid);
  const running = effMode === "replace" && !!existing && isRunning(existing);
  const formBlock = replaceWaits
    ? "Reading the container's current storage…"
    : restoreFormBlock({ mode: effMode, type, block, running, storage, vmidError: vErr, nameError: nErr });

  const archiveSize = toNum(b.size);
  const need = restoreNeed(summary, archiveSize);
  const picked = targets.find((s) => s.storage === storage);
  const fits = storage === FROM_BACKUP ? undefined : fitsStorage(picked, need);
  const isProtectedBackup = isProtected(b);
  const excluded = summary?.disks.filter((d) => d.excluded).map((d) => d.key) ?? [];
  // The guest was renamed, or its VMID now belongs to another one.
  const otherName = existing && summary?.name && summary.name !== guestName(existing) ? summary.name : undefined;
  const subjectName = existing ? guestName(existing) : `${kind.short} ${sourceVmid ?? ""}`;
  const label = effMode === "replace" ? `${kind.short} ${existing?.vmid}` : `${kind.short} ${vmid ?? ""}`.trim();

  const send = async () => {
    if (vmid === undefined) return;
    const body = restoreBody({ mode: effMode, type, vmid, volid: b.volid, storage, name, start, unique });
    return runTask(
      effMode === "replace" ? `Restore ${subjectName}` : `Restore ${kind.short} ${vmid}`,
      () => pve.post<string>(pvePath("nodes", node, type), body),
      { rethrow: true },
    );
  };

  const submit = async () => {
    if (formBlock || busy) return;
    if (effMode === "replace") {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await send();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const shutDown = async () => {
    if (!existing) return;
    setStopping(true);
    // Resolves when the request is accepted, not when the guest is down.
    if ((await runPowerAction(existing, "shutdown")) === undefined) setStopping(false);
  };

  const storageOptions = [
    ...(type === "qemu" ? [{ value: FROM_BACKUP, label: "Same as in the backup" }] : []),
    ...targets.map((s) => ({
      value: s.storage,
      label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}`,
    })),
  ];

  return (
    <>
      <BottomSheet
        pad="none"
        open={open && !confirm}
        desktopMode="drawer"
        onClose={onClose}
        locked={busy}
        title="Restore backup"
        subtitle={<span className="num">{formatDateTime(toNum(b.ctime))}<Gap />{formatBytes(archiveSize)}</span>}
        footer={
          <SheetFooter onClose={onClose} busy={busy}>
            <Button
              variant={effMode === "replace" ? "danger" : "primary"}
              full
              loading={busy}
              disabled={!!formBlock}
              onClick={() => void submit()}
            >
              {effMode === "replace" ? `Replace ${label}…` : `Restore as ${label}`}
            </Button>
          </SheetFooter>
        }
      >
        <div className="space-y-4 px-gutter pt-1 pb-4">
          {existing ? (
            <Segmented
              label="Restore to"
              className="flex w-full"
              value={effMode}
              onChange={pickMode}
              items={[
                { value: "replace", label: `Replace ${kind.short} ${existing.vmid}` },
                { value: "new", label: "New guest" },
              ]}
            />
          ) : (
            sourceVmid !== undefined && (
              <Notice>
                {sameId
                  ? `VMID ${sourceVmid} is now ${GUEST_KIND[sameId.type].short} ${sameId.vmid}${sameId.node !== node ? ` on ${sameId.node}` : ""}, not the guest this backup was taken of: it can only be restored as a new guest.`
                  : `${kind.short} ${sourceVmid} no longer exists: the backup is restored as a new guest.`}
              </Notice>
            )
          )}

          {block && <Notice tone="blocked">{block}</Notice>}
          {error && <Notice tone="warn" copyable>{error}</Notice>}

          {effMode === "replace" && existing && (
            <>
              <Notice tone="warn">
                {guestName(existing)} is overwritten with the backup: its current disks and configuration are destroyed. Snapshots taken since are lost.
              </Notice>
              {otherName && (
                <Notice tone="warn">
                  The backup is of a guest named "{otherName}". {kind.short} {existing.vmid} may be another guest now: check before you replace it.
                </Notice>
              )}
              {excluded.length > 0 && (
                <Notice tone="warn">
                  Not in this backup: {excluded.join(", ")}. Restoring does not bring {excluded.length === 1 ? "its" : "their"} data back.
                </Notice>
              )}
              {running && !block && (
                <div className="rounded-control border border-line p-3">
                  <p className="text-13 leading-snug text-fg-2">
                    {guestName(existing)} is running. It has to be stopped before it can be restored.
                  </p>
                  <Button
                    className="mt-2.5"
                    full
                    icon={<Power size={18} aria-hidden />}
                    loading={stopping}
                    onClick={() => void shutDown()}
                  >
                    Shut down {kind.short} {existing.vmid}
                  </Button>
                </div>
              )}
            </>
          )}

          {effMode === "new" && (
            <>
              <TextField
                label="New VMID"
                value={vmidText}
                onChange={(v) => {
                  setVmidTouched(true);
                  setVmidText(v);
                }}
                error={vmidText ? vErr : undefined}
                hint={nextId.isFetching && !vmidTouched ? "Asking the cluster for the next free id…" : "Must not be in use anywhere in the cluster."}
                inputMode="numeric"
                mono
                autoComplete="off"
              />
              <TextField
                label={type === "qemu" ? "Name (optional)" : "Hostname (optional)"}
                value={name}
                onChange={setName}
                error={nErr}
                hint={summary?.name ? `Empty keeps "${summary.name}".` : "Empty keeps the name in the backup."}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                mono
              />
            </>
          )}

          <Select
            label="Target storage"
            value={storage}
            onChange={(v) => {
              setStorageTouched(true);
              setStorage(v);
            }}
            options={storageOptions}
            disabled={storageOptions.length === 0}
            hint={
              targets.length === 0 && storagesQ.data
                ? `No storage on ${node} holds ${diskContent(type) === "images" ? "VM disks" : "container volumes"}.`
                : storage === FROM_BACKUP
                  ? "Each disk goes back to the storage it was on."
                  : `Needs about ${formatBytes(need)}${summary?.diskBytes !== undefined && archiveSize !== undefined ? ` (disks; the archive is ${formatBytes(archiveSize)})` : ""}.`
            }
            error={fits === false ? `Only ${formatBytes(toNum(picked?.avail))} free on ${storage}: the restore may fail.` : undefined}
          />

          <Switch label="Start after restore" checked={start} onChange={setStart} />
          {effMode === "new" && (
            <Switch
              label="Unique"
              description={`New random MAC addresses, so the copy can run next to ${existing ? guestName(existing) : "the original"}.`}
              checked={unique}
              onChange={setUnique}
            />
          )}
        </div>
        <div className="px-gutter pb-1.5 text-13 font-medium text-fg-2">Backup</div>
        <KeyValue
          className="border-y border-line"
          items={[
            { label: "Backup of", value: existing ? `${otherName ?? guestName(existing)} (${kind.short} ${sourceVmid})` : `${kind.long} ${sourceVmid ?? "?"}`, wrap: true },
            { label: "Created", value: <span className="num">{formatDateTime(toNum(b.ctime))}</span> },
            { label: "Size", value: formatBytes(archiveSize) },
            { label: "Format", value: b.format, mono: true },
            { label: "Storage", value: parseVolid(b.volid).storage, mono: true },
            { label: "Protected", value: isProtectedBackup ? "Yes" : "No" },
            !!b.notes?.trim() && { label: "Notes", value: b.notes.trim(), wrap: true },
          ]}
        />

        <div className="px-gutter pt-4 pb-2">
          <div className="mb-1.5 text-13 font-medium text-fg-2">In the backup</div>
          {config.isPending && config.fetchStatus !== "idle" ? (
            <div className="space-y-2 rounded-control border border-line p-3" aria-busy>
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-52" />
            </div>
          ) : config.isError ? (
            <Notice tone="warn" copyable>Could not read the configuration in the backup: {errorMessage(config.error)}</Notice>
          ) : summary ? (
            <div className="overflow-hidden rounded-control border border-line" data-testid="backup-summary">
              <KeyValue
                items={[
                  !!summary.name && { label: type === "qemu" ? "Name" : "Hostname", value: summary.name, mono: true },
                  { label: "CPU", value: describeCpu(summary) },
                  { label: "Memory", value: summary.memory !== undefined ? formatBytes(summary.memory * 1024 ** 2) : undefined },
                  summary.swap !== undefined && summary.swap > 0 && { label: "Swap", value: formatBytes(summary.swap * 1024 ** 2) },
                  ...summary.disks.map((d) => ({
                    label: d.key,
                    value: (
                      <span className="num">
                        {d.size ?? "?"}
                        {d.storage ? ` on ${d.storage}` : ""}
                        {d.mountpoint && d.key !== "rootfs" ? ` at ${d.mountpoint}` : ""}
                        {d.excluded ? ", data not backed up" : ""}
                      </span>
                    ),
                    wrap: true,
                  })),
                  summary.disks.length === 0 && { label: "Disks", value: "None" },
                ]}
              />
            </div>
          ) : null}
        </div>

      </BottomSheet>

      {existing && (
        <ConfirmSheet
          open={confirm}
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            await send().then(onClose, (e: unknown) => setError(errorMessage(e)));
          }}
          title="Replace the guest with this backup?"
          subject={guestName(existing)}
          subjectDetail={`${kind.short} ${existing.vmid} on ${node}`}
          message={`Its current disks and configuration are destroyed and replaced by the backup of ${otherName ? `"${otherName}" from ` : ""}${formatDateTime(toNum(b.ctime))}. This cannot be undone.`}
          confirmLabel={`Restore ${kind.short} ${existing.vmid}`}
          typeToConfirm={guestName(existing)}
          blocked={mutationBlock(me, existing.vmid) ?? (isRunning(existing) ? "Stop the guest first." : undefined)}
        />
      )}
    </>
  );
}
