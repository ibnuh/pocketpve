import { Archive, ArchiveRestore, Check, DatabaseBackup, ShieldCheck, ShieldOff, TestTube, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, pve, pvePath } from "../../lib/api.ts";
import { resultLine, resultShort, resultTone, useBackupTests } from "../../lib/backup-tests.ts";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatDateTime, formatRelative } from "../../lib/format.ts";
import { useGuestBackups } from "../../lib/guest-queries.ts";
import type { BackupVolume, NodeStorage } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning } from "../../lib/guests.ts";
import { useNow } from "../../lib/hooks.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { isProtected, volumePath } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import {
  BottomSheet,
  Button,
  Card,
  ConfirmSheet,
  EmptyState,
  ErrorState,
  Gap,
  KeyValue,
  Meta,
  Section,
  Select,
  SheetAction,
  SkeletonRows,
  Switch,
  TextField,
} from "../ui/index.ts";
import { TestBackupSheet } from "../backup/TestBackup.tsx";
import type { TestTarget } from "../backup/TestSheet.tsx";
import { volidFile, volidStorage } from "./parse.ts";
import { RestoreSheet } from "./RestoreSheet.tsx";
import { Notice } from "./shared.tsx";
import type { GuestTabProps } from "./shared.tsx";

type Mode = "snapshot" | "suspend" | "stop";
type Compress = "zstd" | "gzip" | "lzo" | "0";

const MODES: { value: Mode; label: string; hint: string; interrupts: boolean }[] = [
  { value: "snapshot", label: "Snapshot", hint: "No downtime: copies a point-in-time view while the guest keeps running.", interrupts: false },
  { value: "suspend", label: "Suspend", hint: "Pauses the guest during the copy for a more consistent result.", interrupts: true },
  { value: "stop", label: "Stop", hint: "Shuts the guest down, backs it up, then starts it again. Most consistent, longest downtime.", interrupts: true },
];
const COMPRESS: { value: Compress; label: string }[] = [
  { value: "zstd", label: "ZSTD (fast and good)" },
  { value: "gzip", label: "GZIP (smaller, slow)" },
  { value: "lzo", label: "LZO (fastest)" },
  { value: "0", label: "None" },
];

function BackupSheet({
  open,
  onClose,
  g,
  storages,
  preferred,
  block,
  guestProtected,
}: Pick<GuestTabProps, "g"> & {
  open: boolean;
  onClose: () => void;
  storages: NodeStorage[];
  preferred: string | undefined;
  block: string | undefined;
  /** The guest is in PROTECTED_VMIDS: the server only accepts a snapshot-mode backup
   *  that prunes nothing (`remove=0`, no `prune-backups`), so the mode is locked. */
  guestProtected: boolean;
}) {
  const [storage, setStorage] = useState("");
  const [mode, setMode] = useState<Mode>("snapshot");
  const [compress, setCompress] = useState<Compress>("zstd");
  const [notes, setNotes] = useState("{{guestname}}");
  const [protect, setProtect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirm, setConfirm] = useState(false);
  const usable = storages.filter((s) => s.active !== 0);
  const first = usable.find((s) => s.storage === preferred)?.storage ?? usable[0]?.storage ?? "";
  // Reset the form when the sheet opens, not when a poll changes `first` while it is open
  // (that would wipe the user's choices and clear `busy` mid-request). Until a storage is
  // known, keep filling it in.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (wasOpen.current) {
      setStorage((cur) => cur || first);
      return;
    }
    wasOpen.current = true;
    setStorage(first);
    setMode("snapshot");
    setCompress("zstd");
    setNotes("{{guestname}}");
    setProtect(false);
    setBusy(false);
    setError(undefined);
  }, [open, first]);

  const kind = GUEST_KIND[g.type];
  const idLabel = `${kind.short} ${g.vmid}`;
  const running = isRunning(g);
  // Locked for a protected guest whatever the state says: the server refuses anything else.
  const sendMode: Mode = guestProtected ? "snapshot" : mode;
  const m = MODES.find((x) => x.value === sendMode);

  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await runTask(
        `Back up ${guestName(g)}`,
        () =>
          pve.post<string>(pvePath("nodes", g.node, "vzdump"), {
            vmid: g.vmid,
            storage,
            mode: sendMode,
            compress,
            "notes-template": notes.trim() || undefined,
            ...(protect ? { protected: 1 } : {}),
            // Never prune older backups from here (and the server requires it for a
            // protected guest). No `prune-backups` either, for the same reason.
            remove: 0,
          }),
        { rethrow: true },
      );
      onClose();
    } catch (e) {
      setError(e instanceof ApiError && e.errors ? errorMessage(e) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = () => {
    if (block || !storage || busy) return;
    if (m?.interrupts && running) setConfirm(true);
    else void start();
  };

  return (
    <>
      <BottomSheet
        open={open && !confirm}
        onClose={onClose}
        locked={busy}
        title="Back up now"
        subtitle={<Meta items={[guestName(g), idLabel]} />}
        footer={
          <div className="flex gap-3">
            <Button full onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" full loading={busy} disabled={!!block || !storage} onClick={submit}>
              Back up {idLabel}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {block && <Notice tone="blocked">{block}</Notice>}
          {error && <Notice tone="warn" copyable>{error}</Notice>}
          {guestProtected && !block && (
            <Notice>
              {idLabel} is protected on the server (PROTECTED_VMIDS), so it is backed up in snapshot mode only,
              without downtime, and older backups are not pruned. Stop and suspend would take it down.
            </Notice>
          )}
          <Select
            label="Storage"
            value={storage}
            onChange={setStorage}
            options={storages.map((s) => ({
              value: s.storage,
              label: `${s.storage}${s.avail !== undefined ? ` (${formatBytes(s.avail)} free)` : ""}`,
              disabled: s.active === 0,
            }))}
          />
          <div>
            <div id="backup-mode" className="mb-1.5 text-13 font-medium text-fg-2">
              Mode
            </div>
            <div role="radiogroup" aria-labelledby="backup-mode" className="divide-y divide-line overflow-hidden rounded-control border border-line-strong bg-surface-2">
              {MODES.map((x) => {
                const refused = guestProtected && x.value !== "snapshot";
                const on = sendMode === x.value;
                return (
                  <button
                    key={x.value}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={refused}
                    onClick={() => setMode(x.value)}
                    className="flex min-h-13 w-full items-center gap-3 px-3 py-2 text-left disabled:opacity-45"
                  >
                    <span
                      className={cx(
                        "flex size-5 shrink-0 items-center justify-center rounded-full border",
                        on ? "border-accent bg-accent text-accent-fg" : "border-line-strong",
                      )}
                      aria-hidden
                    >
                      {on && <Check size={13} strokeWidth={3} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-15 font-medium">{x.label}</span>
                      <span className="block text-13 leading-snug text-fg-2">
                        {refused ? "Not offered for a protected guest: it would interrupt it." : x.hint}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <Select label="Compression" value={compress} onChange={setCompress} options={COMPRESS} />
          <TextField
            label="Notes (optional)"
            value={notes}
            onChange={setNotes}
            hint="Template: {{guestname}}, {{vmid}}, {{node}} and {{cluster}} are filled in."
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <Switch label="Protected" description="Protected backups cannot be deleted or pruned until unprotected." checked={protect} onChange={setProtect} />
        </div>
      </BottomSheet>
      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => start()}
        title={sendMode === "stop" ? "Stop the guest for this backup?" : "Suspend the guest for this backup?"}
        subject={guestName(g)}
        subjectDetail={`${idLabel} on ${g.node}`}
        message={
          sendMode === "stop"
            ? "The guest is shut down for the whole backup and started again afterwards. Its services are unavailable meanwhile."
            : "The guest is paused while its data is copied. Its services do not respond meanwhile."
        }
        confirmLabel={`${m?.label ?? ""} and back up`}
        blocked={block}
      />
    </>
  );
}

export function BackupsTab({ g }: GuestTabProps) {
  const me = useSession();
  const backups = useGuestBackups(g);
  const now = useNow(30_000);
  const [sheet, setSheet] = useState(false);
  const [picked, setPicked] = useState<string | undefined>();
  const [del, setDel] = useState<BackupVolume | undefined>();
  const [restore, setRestore] = useState<BackupVolume | undefined>();
  const [test, setTest] = useState<TestTarget | null>(null);
  const tests = useBackupTests().data;
  const testOf = (volid: string) => tests?.results.find((r) => r.volid === volid);
  const lastDel = useRef(del);
  if (del) lastDel.current = del;
  const d = del ?? lastDel.current;

  const kind = GUEST_KIND[g.type];
  const name = guestName(g);
  // Taking a backup is allowed for a protected guest, in snapshot mode without pruning only
  // (the server refuses anything else; see BackupSheet).
  const block = mutationBlock(me);
  // Deleting an existing backup of a protected guest, or removing its protection, is
  // refused by the server; the UI disables both up front with the same reason.
  const volBlock = mutationBlock(me, g.vmid);
  // mutationBlock(me, vmid) blocks more than mutationBlock(me) exactly when the guest is protected.
  const guestProtected = !block && !!volBlock;
  const list = backups.list;
  // Every storage lists on its own, and a later one can hold newer backups, which would push
  // the rows already on screen down. So the first rows wait for the others, but not for long:
  // a storage that hangs must not hold back what has arrived.
  const partial = backups.isLoading && list.length > 0;
  const [waitedEnough, setWaitedEnough] = useState(false);
  useEffect(() => {
    if (!partial) return;
    const t = setTimeout(() => setWaitedEnough(true), 1000);
    return () => clearTimeout(t);
  }, [partial]);
  const holding = backups.isLoading && (list.length === 0 || !waitedEnough);
  const p = list.find((b) => b.volid === picked);
  const lastP = useRef(p);
  if (p) lastP.current = p;
  const shown = p ?? lastP.current;
  const storages = backups.storages ?? [];

  const setProtected = (b: BackupVolume, on: boolean) =>
    runTask(on ? "Backup protected" : "Backup protection removed", () =>
      pve.put(volumePath(g.node, volidStorage(b.volid), b.volid), { protected: on ? 1 : 0 }),
    );

  return (
    <>
      <Section>
        <Button
          variant="primary"
          full
          className="desk:w-auto desk:px-6"
          icon={<DatabaseBackup size={18} aria-hidden />}
          disabled={!!block || storages.length === 0 || !!g.template}
          onClick={() => setSheet(true)}
        >
          Back up now
        </Button>
        {block && <Notice tone="blocked" className="mt-2.5">{block}</Notice>}
        {backups.storages && storages.length === 0 && (
          <Notice className="mt-2.5">No storage on {g.node} accepts backups. Enable the "backup" content type on one first.</Notice>
        )}
      </Section>

      {backups.failed.length > 0 && list.length > 0 && !holding && (
        <Notice tone="warn" className="mb-5" copyable>
          Could not list {backups.failed.map((f) => f.storage).join(", ")}: {errorMessage(backups.failed[0]?.error)}
        </Notice>
      )}

      {holding ? (
        <Card pad="none">
          <SkeletonRows count={4} />
        </Card>
      ) : backups.error !== undefined ? (
        <ErrorState error={backups.error} onRetry={backups.refetch} retrying={backups.isFetching} />
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Archive size={22} aria-hidden />}
          title="No backups"
          description={`No backup of ${name} was found on ${storages.map((s) => s.storage).join(", ") || "any storage"}.`}
        />
      ) : (
        <Section title={`${list.length} ${list.length === 1 ? "backup" : "backups"}, newest first`}>
          <Card pad="none">
            {list.map((b) => (
              <button
                key={b.volid}
                type="button"
                data-backup={b.volid}
                onClick={() => setPicked(b.volid)}
                className="pressable flex min-h-14 w-full items-center gap-3 px-gutter py-2.5 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="num truncate text-15 font-medium leading-snug">{formatDateTime(b.ctime)}</span>
                    {isProtected(b) && <ShieldCheck size={14} className="shrink-0 text-accent" aria-label="protected" />}
                  </span>
                  <span className="num block truncate text-13 leading-snug text-fg-2">
                    {formatBytes(b.size)}<Gap />{volidStorage(b.volid)}
                    {b.notes?.trim() ? <><Gap />{b.notes.trim().split("\n")[0]}</> : null}
                  </span>
                  {testOf(b.volid) && <span className={cx("num block truncate text-13 leading-snug", resultTone(testOf(b.volid)!))}>{resultShort(testOf(b.volid)!, now)}</span>}
                </span>
                <span className="num shrink-0 text-xs text-fg-2">{formatRelative((b.ctime ?? 0) * 1000, Math.max(now, (b.ctime ?? 0) * 1000))}</span>
              </button>
            ))}
          </Card>
        </Section>
      )}

      <BackupSheet
        open={sheet}
        onClose={() => setSheet(false)}
        g={g}
        storages={storages}
        preferred={list[0] ? volidStorage(list[0].volid) : undefined}
        block={block}
        guestProtected={guestProtected}
      />

      <BottomSheet
        pad="none"
        open={!!p}
        onClose={() => setPicked(undefined)}
        title={<span className="num">Backup of {formatDateTime(shown?.ctime)}</span>}
        subtitle={shown ? <Meta items={[name, formatBytes(shown.size)]} /> : undefined}
      >
        {shown && (
          <>
            <KeyValue
              className="mb-1 border-y border-line"
              items={[
                { label: "Storage", value: volidStorage(shown.volid), mono: true },
                { label: "File", value: volidFile(shown.volid), mono: true, wrap: true },
                { label: "Format", value: shown.format, mono: true },
                shown.notes?.trim() ? { label: "Notes", value: shown.notes.trim(), wrap: true } : null,
                shown.verification?.state ? { label: "Verification", value: shown.verification.state } : null,
                shown.encrypted ? { label: "Encrypted", value: "Yes" } : null,
                { label: "Protected", value: isProtected(shown) ? "Yes" : "No" },
              ]}
            />
            {testOf(shown.volid) && (
              <p tabIndex={-1} data-testid="test-result" className={cx("num select-text px-gutter py-2 text-13 leading-snug", resultTone(testOf(shown.volid)!))}>
                {resultLine(testOf(shown.volid)!, now)}
              </p>
            )}
            {volBlock && <Notice tone="blocked" className="mx-gutter my-2">{volBlock}</Notice>}
            <SheetAction
              icon={<TestTube size={18} aria-hidden />}
              label="Test this backup"
              description={block ?? "Restore it to a temporary guest without network, start it, then delete it"}
              disabled={!!block}
              onClick={() => {
                setPicked(undefined);
                setTest({ node: g.node, volid: shown.volid });
              }}
            />
            <SheetAction
              icon={<ArchiveRestore size={18} aria-hidden />}
              label="Restore…"
              description={
                block ??
                (guestProtected
                  ? "As a new guest only: this guest is protected"
                  : `Replace ${name} with this backup, or restore it as a new guest`)
              }
              disabled={!!block}
              onClick={() => {
                setPicked(undefined);
                setRestore(shown);
              }}
            />
            <SheetAction
              icon={isProtected(shown) ? <ShieldOff size={18} aria-hidden /> : <ShieldCheck size={18} aria-hidden />}
              label={isProtected(shown) ? "Remove protection" : "Protect"}
              description={isProtected(shown) ? "Allow this backup to be deleted or pruned" : "Keep this backup from being deleted or pruned"}
              disabled={!!volBlock}
              onClick={() => void setProtected(shown, !isProtected(shown))}
            />
            <SheetAction
              icon={<Trash2 size={18} aria-hidden />}
              label="Delete backup"
              description={isProtected(shown) ? "Protected: remove the protection first" : "Remove this backup file from the storage"}
              tone="danger"
              disabled={!!volBlock || isProtected(shown)}
              onClick={() => {
                setPicked(undefined);
                setDel(shown);
              }}
            />
          </>
        )}
      </BottomSheet>

      <TestBackupSheet target={test} onClose={() => setTest(null)} />

      <RestoreSheet
        open={!!restore}
        onClose={() => setRestore(undefined)}
        node={g.node}
        backup={restore}
        type={g.type}
        sourceVmid={g.vmid}
      />

      {d && (
        <ConfirmSheet
          open={!!del}
          onClose={() => setDel(undefined)}
          onConfirm={() => runTask(`Delete backup of ${name}`, () => pve.del<string>(volumePath(g.node, volidStorage(d.volid), d.volid)))}
          title="Delete this backup?"
          subject={<span className="num">Backup of {formatDateTime(d.ctime)}</span>}
          subjectDetail={<Meta items={[name, `${kind.short} ${g.vmid}`, `${formatBytes(d.size)} on ${volidStorage(d.volid)}`]} />}
          message="The backup file is removed from the storage and cannot be recovered. The guest itself is not touched."
          confirmLabel="Delete backup"
          typeToConfirm={String(g.vmid)}
          blocked={volBlock}
        />
      )}
    </>
  );
}
