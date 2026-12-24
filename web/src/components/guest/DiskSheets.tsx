/** Move a disk to another storage, and delete an unused one. Loaded on first use. */
import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage, pve } from "../../lib/api.ts";
import { formatBytes } from "../../lib/format.ts";
import { guestApi, useGuestSnapshots } from "../../lib/guest-queries.ts";
import type { GuestConfig, GuestRef } from "../../lib/guest-queries.ts";
import { isRunning } from "../../lib/guests.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { useNodeStorages } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, ConfirmSheet, Gap, Meta, Select, Switch } from "../ui/index.ts";
import { fit, movableVolume, moveRequest, moveTargets, ownedBy, snapshotVolumes, unusedVolume } from "./movedisk.ts";
import { STALE_CONFIG, isStaleConfig } from "./netconfig.ts";
import { Notice } from "./shared.tsx";

export interface DiskSheetProps {
  open: boolean;
  onClose: () => void;
  g: GuestResource;
  gref: GuestRef;
  cfg: GuestConfig;
  diskKey: string;
  name: string;
  /** "VM 106" */
  idLabel: string;
  block: string | undefined;
}

/** The volumes the guest's snapshots point to; undefined until all of them are known. */
function useSnapshotVolumes(gref: GuestRef) {
  const list = useGuestSnapshots(gref);
  const names = (list.data ?? []).filter((s) => s.name !== "current").map((s) => s.name);
  const configs = useQueries({
    queries: names.map((n) => ({
      queryKey: ["pve", "guest", gref.type, gref.vmid, "snapshot-config", n],
      queryFn: ({ signal }: { signal: AbortSignal }) => pve.get<GuestConfig>(guestApi(gref, "snapshot", n, "config"), undefined, signal),
      staleTime: 10_000,
    })),
  });
  const data = configs.flatMap((q) => (q.data ? [q.data] : []));
  const ready = !!list.data && data.length === names.length;
  return {
    volumes: ready ? snapshotVolumes(gref.type, data) : undefined,
    count: names.length,
    failed: list.isError || configs.some((q) => q.isError),
  };
}

export default function DiskSheet(props: DiskSheetProps) {
  // By key: after a delete the entry is gone while the sheet is still closing.
  return props.diskKey.startsWith("unused") ? <DeleteUnused {...props} /> : <MoveDisk {...props} />;
}

function MoveDisk({ open, onClose, g, gref, cfg, diskKey, name, idLabel, block }: DiskSheetProps) {
  // Read once on opening: the digest belongs to these values.
  const [start, setStart] = useState(cfg);
  const [target, setTarget] = useState("");
  const [deleteOld, setDeleteOld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  useOnOpen(open, () => {
    setStart(cfg);
    setTarget("");
    setDeleteOld(false);
    setBusy(false);
    setMessage(undefined);
  });
  const storages = useNodeStorages(gref.node);
  const snaps = useSnapshotVolumes(gref);
  const disk = movableVolume(g.type, diskKey, start[diskKey]);
  const targets = disk ? moveTargets(g.type, storages.data, disk.storage) : [];
  const chosen = targets.find((s) => s.storage === target);
  const room = chosen && disk ? fit(chosen, disk.bytes) : undefined;
  const running = isRunning(g);
  const template = Number(start.template ?? 0) === 1;
  const inSnapshot = !!disk && !!snaps.volumes?.has(disk.volid);
  const own = !!disk && ownedBy(disk.volid, g.vmid);
  const canDelete = own && !!snaps.volumes && !inSnapshot;
  const willDelete = deleteOld && canDelete;

  const blocked =
    block ??
    (g.type === "lxc" && running
      ? "Stop the container first: Proxmox cannot move a volume of a running container. PocketPVE does not stop it for you."
      : g.type === "lxc" && Number(start.protection ?? 0) === 1
        ? "Proxmox's protection option is on for this container, so its volumes cannot be moved."
        : diskKey === "tpmstate0" && running
          ? "Stop the VM first: Proxmox cannot move the TPM state while it runs."
          : g.lock
            ? `The guest is locked (${g.lock}).`
            : undefined);

  const move = async () => {
    if (!disk || !chosen) return;
    setBusy(true);
    setMessage(undefined);
    const req = moveRequest(g.type, diskKey, chosen.storage, willDelete, start.digest);
    try {
      await runTask(`Move ${diskKey} of ${name} to ${chosen.storage}`, () => pve.post(guestApi(gref, req.path), req.body), { rethrow: true });
      onClose();
    } catch (e) {
      const text = errorMessage(e);
      setMessage(isStaleConfig(text) ? STALE_CONFIG : text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title={`Move ${diskKey}`}
      subtitle={<Meta items={[name, idLabel]} />}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={willDelete ? "danger" : "primary"} full loading={busy} disabled={!!blocked || !chosen || room?.level === "block"} onClick={() => void move()}>
            {willDelete ? "Move and delete" : "Move disk"}
          </Button>
        </div>
      }
    >
      {!disk ? (
        <p className="text-sm text-fg-2">This disk is no longer in the configuration.</p>
      ) : (
        <div className="space-y-4">
          {blocked && <Notice tone="blocked">{blocked}</Notice>}
          <p tabIndex={-1} className="num select-text break-all font-mono text-13 text-fg-2">
            {disk.volid}
            {disk.bytes !== undefined && <><Gap />{formatBytes(disk.bytes)}</>}
          </p>
          <Select
            label="Target storage"
            value={chosen ? target : ""}
            onChange={(v) => {
              setTarget(v);
              setMessage(undefined);
            }}
            options={[
              { value: "", label: targets.length ? "Pick a storage" : storages.data ? "None available" : "Loading…" },
              ...targets.map((s) => ({ value: s.storage, label: `${s.storage}${s.avail !== undefined ? ` (${formatBytes(s.avail)} free)` : ""}` })),
            ]}
            hint={
              storages.data && !targets.length
                ? `No other active storage on ${gref.node} takes ${g.type === "qemu" ? "VM disks" : "container volumes"}.`
                : chosen?.type
                  ? `${chosen.type}${chosen.avail !== undefined ? `, ${formatBytes(chosen.avail)} free` : ""}`
                  : undefined
            }
            disabled={!!blocked || targets.length === 0}
          />
          {room?.note === "too-big" && <Notice tone="warn">{chosen?.storage} has only {formatBytes(chosen?.avail)} free: the disk does not fit.</Notice>}
          {room?.note === "worst-case" && (
            <Notice tone="warn">
              The disk is {formatBytes(disk.bytes)} and {chosen?.storage} has {formatBytes(chosen?.avail)} free. That size is the worst case: a thin copy only takes what the disk holds. If it does not fit, the move fails.
            </Notice>
          )}
          {room?.note === "unknown" && <Notice tone="warn">Whether it fits cannot be checked.</Notice>}
          <Switch
            label="Delete the old copy afterwards"
            description={`Off: the old copy stays as an unused disk on ${disk.storage} and its space is not freed.`}
            checked={willDelete}
            onChange={setDeleteOld}
            disabled={!!blocked || !canDelete}
          />
          {inSnapshot && (
            <Notice tone="warn">
              A snapshot uses this disk. Proxmox does not move snapshots and refuses to delete the old copy: it stays as an unused disk, and the snapshots still point to it.
            </Notice>
          )}
          {!own && <Notice tone="warn">This volume is not named as a disk of {idLabel}, so it may be another guest&apos;s. The old copy is kept.</Notice>}
          {!snaps.volumes && (
            <Notice>{snaps.failed ? "The snapshots cannot be read, so the old copy is kept." : "Checking the snapshots…"}</Notice>
          )}
          {template && willDelete && <Notice tone="warn">Linked clones of this template may still need the old disk.</Notice>}
          {g.type === "qemu" && running && !blocked && <Notice>The VM keeps running while the disk is copied.</Notice>}
          {message && (
            <Notice tone="warn" copyable>
              {message}
            </Notice>
          )}
        </div>
      )}
    </BottomSheet>
  );
}

function DeleteUnused({ open, onClose, g, gref, cfg, diskKey, name, idLabel, block }: DiskSheetProps) {
  const [start, setStart] = useState(cfg);
  useOnOpen(open, () => setStart(cfg));
  const snaps = useSnapshotVolumes(gref);
  const disk = unusedVolume(diskKey, start[diskKey]);
  if (!disk) return null;
  const blocked =
    block ??
    (!ownedBy(disk.volid, g.vmid)
      ? `This volume is not named as a disk of ${idLabel}, so it may be another guest's. PocketPVE does not delete it.`
      : Number(start.protection ?? 0) === 1
        ? "Proxmox's protection option is on for this guest, so its disks cannot be deleted."
        : snaps.volumes?.has(disk.volid)
          ? "A snapshot still uses this volume. Delete that snapshot first."
          : !snaps.volumes
            ? snaps.failed
              ? "The snapshots cannot be read, so it is not known whether one still uses this volume."
              : "Checking the snapshots…"
            : undefined);

  const remove = () =>
    runTask(`${name}: ${diskKey} deleted`, async () => {
      try {
        return await pve.put(guestApi(gref, "config"), { delete: diskKey, ...(typeof start.digest === "string" ? { digest: start.digest } : {}) });
      } catch (e) {
        throw isStaleConfig(errorMessage(e)) ? new Error(STALE_CONFIG) : e;
      }
    });

  return (
    <ConfirmSheet
      open={open}
      onClose={onClose}
      onConfirm={remove}
      title="Delete unused disk?"
      subject={disk.volid}
      subjectDetail={<Meta items={[`${diskKey} of ${name}`, idLabel]} />}
      message={`Deletes the volume ${disk.volume} from the storage ${disk.storage} for good. This cannot be undone.`}
      confirmLabel="Delete disk"
      typeToConfirm={disk.volume}
      blocked={blocked}
    />
  );
}
