import { Camera, CornerDownRight, History, MapPin, MemoryStick, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, errorMessage, pve } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { formatDateTime, formatRelative } from "../../lib/format.ts";
import { guestApi, useGuestSnapshots } from "../../lib/guest-queries.ts";
import type { SnapshotInfo } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning } from "../../lib/guests.ts";
import { useNow } from "../../lib/hooks.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, ConfirmSheet, EmptyState, ErrorState, Gap, Meta, Section, SheetAction, SkeletonRows, Switch, Textarea, TextField } from "../ui/index.ts";
import { defaultSnapshotName, orderSnapshots, snapshotNameError } from "./parse.ts";
import { Notice } from "./shared.tsx";
import type { GuestTabProps } from "./shared.tsx";

function CreateSheet({
  open,
  onClose,
  g,
  gref,
  existing,
  block,
}: Pick<GuestTabProps, "g" | "gref"> & { open: boolean; onClose: () => void; existing: string[]; block: string | undefined }) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [ram, setRam] = useState(false);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  useEffect(() => {
    if (open) {
      setName(defaultSnapshotName());
      setDesc("");
      setRam(false);
      setBusy(false);
      setTouched(false);
      setServerError(undefined);
      setFailed(undefined);
    }
  }, [open]);

  const kind = GUEST_KIND[g.type];
  const invalid = snapshotNameError(name, existing);
  const canRam = g.type === "qemu" && isRunning(g);

  const submit = async () => {
    setTouched(true);
    if (invalid || block || busy) return;
    setBusy(true);
    setServerError(undefined);
    setFailed(undefined);
    try {
      await runTask(
        `Snapshot ${guestName(g)}`,
        () =>
          pve.post<string>(guestApi(gref, "snapshot"), {
            snapname: name,
            description: desc.trim() || undefined,
            ...(canRam && ram ? { vmstate: 1 } : {}),
          }),
        { rethrow: true },
      );
      onClose();
    } catch (e) {
      const refused = e instanceof ApiError ? e.errors?.snapname?.trim() : undefined;
      if (refused) setServerError(refused);
      else setFailed(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title="Take snapshot"
      subtitle={<Meta items={[guestName(g), `${kind.short} ${g.vmid}`]} />}
      footer={
        <div className="space-y-3">
          {failed && <Notice tone="warn" copyable>{failed}</Notice>}
          <div className="flex gap-3">
            <Button full onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" full loading={busy} disabled={!!block || (touched && !!invalid)} onClick={() => void submit()}>
              Take snapshot
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        <TextField
          label="Name"
          value={name}
          onChange={(v) => {
            setName(v);
            setTouched(true);
            setServerError(undefined);
          }}
          onEnter={() => void submit()}
          error={serverError ?? (touched ? invalid : undefined)}
          hint="Starts with a letter; letters, digits, _ and -; at most 40."
          mono
          maxLength={60}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
        />
        <Textarea label="Description (optional)" value={desc} onChange={setDesc} rows={2} />
        {g.type === "qemu" && (
          <Switch
            label="Include RAM"
            description={
              canRam
                ? "Also save the running memory, so a rollback resumes exactly here. Slower and larger."
                : "Only possible while the VM is running."
            }
            checked={canRam && ram}
            disabled={!canRam}
            onChange={setRam}
          />
        )}
      </div>
    </BottomSheet>
  );
}

export function SnapshotsTab({ g, gref, block }: GuestTabProps) {
  const me = useSession();
  const q = useGuestSnapshots(gref);
  const now = useNow(30_000);
  const rows = useMemo(() => orderSnapshots(q.data ?? []), [q.data]);
  const real = rows.filter((r) => !r.isCurrent);
  const [create, setCreate] = useState(false);
  const [picked, setPicked] = useState<SnapshotInfo | undefined>();
  const [confirm, setConfirm] = useState<{ snap: SnapshotInfo; what: "rollback" | "delete" } | undefined>();
  const [startAfter, setStartAfter] = useState(false);
  const lastPicked = useRef(picked);
  if (picked) lastPicked.current = picked;
  const lastConfirm = useRef(confirm);
  if (confirm) lastConfirm.current = confirm;
  const p = picked ?? lastPicked.current;
  const c = confirm ?? lastConfirm.current;

  const kind = GUEST_KIND[g.type];
  const name = guestName(g);
  const idLabel = `${kind.short} ${g.vmid}`;
  // The server allows creating a snapshot on a protected guest; rollback/delete are "change".
  const createBlock = mutationBlock(me, g.vmid, "snapshot-create");
  const wasRunning = isRunning(g);

  const open = (what: "rollback" | "delete") => {
    if (!p) return;
    setPicked(undefined);
    setStartAfter(wasRunning);
    setConfirm({ snap: p, what });
  };

  const run = () => {
    if (!c) return;
    if (c.what === "delete")
      return runTask(`Delete snapshot ${c.snap.name}`, () => pve.del<string>(guestApi(gref, "snapshot", c.snap.name)));
    return runTask(`Roll back ${name} to ${c.snap.name}`, () =>
      pve.post<string>(guestApi(gref, "snapshot", c.snap.name, "rollback"), startAfter ? { start: 1 } : {}),
    );
  };

  return (
    <>
      <Section>
        <Button variant="primary" full className="desk:w-auto desk:px-6" icon={<Camera size={18} aria-hidden />} disabled={!!createBlock || !!g.template} onClick={() => setCreate(true)}>
          Take snapshot
        </Button>
        {createBlock && <Notice tone="blocked" className="mt-2.5">{createBlock}</Notice>}
      </Section>

      {!q.data ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <Card pad="none">
            <SkeletonRows count={3} />
          </Card>
        )
      ) : real.length === 0 ? (
        <EmptyState
          icon={<Camera size={22} aria-hidden />}
          title="No snapshots"
          description="A snapshot records the disks at one moment, so you can roll back after a bad change."
        />
      ) : (
        <Section title={`${real.length} ${real.length === 1 ? "snapshot" : "snapshots"}, oldest first`}>
          <Card pad="none">
            {rows.map((r) => {
              const indent = Math.min(r.depth, 3) * 18;
              if (r.isCurrent) {
                return (
                  <div key="current" className="flex min-h-14 items-center gap-3 py-2.5 pr-gutter" style={{ paddingLeft: 16 + indent }}>
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                      <MapPin size={16} aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-15 font-medium leading-snug">You are here</span>
                      <span className="block truncate text-13 leading-snug text-fg-2">
                        Current state{r.snap.parent ? `, based on ${r.snap.parent}` : ""}
                      </span>
                    </span>
                  </div>
                );
              }
              const s = r.snap;
              return (
                <button
                  key={s.name}
                  type="button"
                  onClick={() => setPicked(s)}
                  className="pressable flex min-h-14 w-full items-center gap-3 py-2.5 pr-gutter text-left"
                  style={{ paddingLeft: 16 + indent }}
                >
                  <span className={cx("flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-2 text-fg-2")}>
                    {r.depth > 0 ? <CornerDownRight size={16} aria-hidden /> : <Camera size={16} aria-hidden />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-sm font-medium leading-snug">{s.name}</span>
                      {!!s.vmstate && <MemoryStick size={13} className="shrink-0 text-fg-2" aria-label="includes RAM" />}
                    </span>
                    <span className="num block truncate text-13 leading-snug text-fg-2">
                      {formatDateTime(s.snaptime)}
                      {r.from ? <><Gap />from {r.from}</> : null}
                    </span>
                    {s.description?.trim() && <span className="block truncate text-13 leading-snug text-fg-2">{s.description.trim()}</span>}
                  </span>
                  <span className="num shrink-0 text-xs text-fg-2">{formatRelative((s.snaptime ?? 0) * 1000, Math.max(now, (s.snaptime ?? 0) * 1000))}</span>
                </button>
              );
            })}
          </Card>
        </Section>
      )}

      <CreateSheet open={create} onClose={() => setCreate(false)} g={g} gref={gref} existing={real.map((r) => r.snap.name)} block={createBlock} />

      <BottomSheet
        pad="none"
        open={!!picked}
        onClose={() => setPicked(undefined)}
        title={<span className="font-mono">{p?.name}</span>}
        subtitle={p ? <Meta items={[formatDateTime(p.snaptime), !!p.vmstate && "includes RAM"]} /> : undefined}
      >
        {p?.description?.trim() && <p tabIndex={-1} className="select-text whitespace-pre-wrap break-words px-gutter pb-2 text-sm text-fg-2">{p.description.trim()}</p>}
        {block && <Notice tone="blocked" className="mx-gutter mb-2">{block}</Notice>}
        <SheetAction
          icon={<History size={18} aria-hidden />}
          label="Roll back to this snapshot"
          description="Discard the current state and return to this point"
          disabled={!!block}
          onClick={() => open("rollback")}
        />
        <SheetAction
          icon={<Trash2 size={18} aria-hidden />}
          label="Delete snapshot"
          description="The guest keeps running as it is; only this restore point goes"
          tone="danger"
          disabled={!!block}
          onClick={() => open("delete")}
        />
      </BottomSheet>

      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => run()}
          title={c.what === "rollback" ? "Roll back to this snapshot?" : "Delete this snapshot?"}
          subject={<span className="font-mono">{c.snap.name}</span>}
          subjectDetail={<Meta items={[name, idLabel, formatDateTime(c.snap.snaptime)]} />}
          message={
            c.what === "rollback" ? (
              <>
                <span className="block">
                  <strong className="font-semibold text-fg">The current state is lost:</strong> everything written since{" "}
                  {formatDateTime(c.snap.snaptime)} is discarded and cannot be recovered.
                  {wasRunning ? " The guest is stopped first." : ""}
                </span>
                <Switch
                  className="mt-2 text-fg"
                  label="Start after rollback"
                  description={c.snap.vmstate ? "This snapshot includes RAM and resumes running either way." : undefined}
                  checked={startAfter}
                  onChange={setStartAfter}
                />
              </>
            ) : (
              "This restore point is removed for good. The guest and its other snapshots are not affected."
            )
          }
          confirmLabel={c.what === "rollback" ? `Roll back ${idLabel}` : "Delete snapshot"}
          typeToConfirm={c.what === "rollback" ? c.snap.name : undefined}
          blocked={block}
        />
      )}
    </>
  );
}
