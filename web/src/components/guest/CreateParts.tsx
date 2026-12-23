/** Building blocks shared by the New container and New VM pages. */
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { errorMessage } from "../../lib/api.ts";
import { formatBytes } from "../../lib/format.ts";
import { useNextVmid } from "../../lib/guest-queries.ts";
import { mutationBlock, useGuests, useNodeStatus, useSession } from "../../lib/queries.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { toNum } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, KeyValue, Section, Select, TextField } from "../ui/index.ts";
import type { KeyValueItem } from "../ui/index.ts";
import { diskSizeError, fitsGiB } from "./create.ts";
import { formatMiB, memoryPresets, stepMemory } from "./resources.ts";
import { vmidError } from "./restore.ts";
import { Notice } from "./shared.tsx";
import { Stepper } from "./Stepper.tsx";

/** A titled card of form fields. */
export function FormSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Section title={title}>
      <Card className="space-y-4">{children}</Card>
    </Section>
  );
}

/** The new VMID: prefilled from `cluster/nextid` until edited, checked against the cluster. */
export function useNewVmid() {
  const guests = useGuests();
  const used = useMemo(() => (guests.data ?? []).map((g) => g.vmid), [guests.data]);
  const next = useNextVmid(true);
  const [text, setText] = useState("");
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched && next.data !== undefined) setText(String(next.data));
  }, [touched, next.data]);
  const error = vmidError(text, used);
  return {
    text,
    set: (v: string) => {
      setTouched(true);
      setText(v);
    },
    error,
    vmid: error ? undefined : Number(text.trim()),
    hint: next.isFetching && !touched ? "Asking the cluster for the next free id…" : "Must not be in use anywhere in the cluster.",
  };
}

export function VmidField({ v, show }: { v: ReturnType<typeof useNewVmid>; show: boolean }) {
  return (
    <TextField
      label="VMID"
      value={v.text}
      onChange={v.set}
      error={show || v.text ? v.error : undefined}
      hint={v.hint}
      inputMode="numeric"
      mono
      autoComplete="off"
    />
  );
}

/** The node's CPU count and RAM in MiB, for the stepper limits. */
export function useNodeLimits(node: string | undefined) {
  const status = useNodeStatus(node).data;
  return {
    cpus: status?.cpuinfo?.cpus ?? 64,
    memMiB: status?.memory?.total ? Math.floor(status.memory.total / 1024 ** 2) : 1024 * 1024,
  };
}

const MEM_MIN = 64;

export function CoresStepper({ value, onChange, max }: { value: number; onChange: (v: number) => void; max: number }) {
  return (
    <Stepper
      label="Cores"
      value={value}
      onChange={onChange}
      min={1}
      max={max}
      quick={[1, 2, 4, 8].filter((v) => v <= max).map((v) => ({ value: v, label: String(v) }))}
      hint={`The host has ${max} CPUs.`}
    />
  );
}

export function MemoryStepper({ label = "Memory", value, onChange, max, min = MEM_MIN, hint }: { label?: string; value: number; onChange: (v: number) => void; max: number; min?: number; hint?: ReactNode }) {
  return (
    <Stepper
      label={label}
      value={value}
      onChange={onChange}
      min={min}
      max={max}
      step={(v, dir) => stepMemory(v, dir, min, max)}
      format={(v) => (v === 0 ? "none" : formatMiB(v))}
      quick={[...(min === 0 ? [0] : []), ...memoryPresets(Math.min(max, 16384), Math.max(min, 256))].map((m) => ({ value: m, label: m === 0 ? "None" : formatMiB(m) }))}
      hint={hint}
    />
  );
}

/** Storage picker plus size stepper for the new disk, with a free space warning. */
export function DiskFields({
  storages,
  storage,
  onStorage,
  sizeGiB,
  onSize,
  emptyHint,
  extraGiB = 0,
  storageError,
}: {
  storages: readonly NodeStorage[];
  storage: string;
  onStorage: (v: string) => void;
  sizeGiB: number;
  onSize: (v: number) => void;
  emptyHint: string;
  /** EFI/TPM volumes that come on top. */
  extraGiB?: number;
  /** The form's own complaint about the storage (none picked), once it is shown. */
  storageError?: string | undefined;
}) {
  const picked = storages.find((s) => s.storage === storage);
  const fits = fitsGiB(picked, sizeGiB + extraGiB);
  const usedFraction = picked?.used_fraction;
  return (
    <>
      <Select
        label="Storage"
        value={storage}
        onChange={onStorage}
        options={storages.map((s) => ({ value: s.storage, label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}` }))}
        disabled={storages.length === 0}
        hint={storages.length === 0 ? emptyHint : picked?.type ? `${picked.type}${usedFraction !== undefined ? `, ${Math.round(usedFraction * 100)}% used` : ""}` : undefined}
        error={
          storageError ??
          (fits === false
            ? `Only ${formatBytes(toNum(picked?.avail))} free on ${storage}.${picked?.type === "lvmthin" || picked?.type === "zfspool" ? " Thin storage allows it, but the disk cannot fill up." : ""}`
            : undefined)
        }
      />
      <Stepper
        label="Disk size"
        value={sizeGiB}
        onChange={onSize}
        min={1}
        max={4096}
        step={(v, dir) => (dir === 1 ? (v < 8 ? v + 1 : v < 64 ? v + 8 : v + 32) : v <= 8 ? v - 1 : v <= 64 ? v - 8 : v - 32)}
        format={(v) => `${v} GiB`}
        quick={[2, 8, 16, 32, 64].map((v) => ({ value: v, label: `${v} GiB` }))}
        error={diskSizeError(sizeGiB)}
      />
    </>
  );
}

/**
 * The review step: everything that will be sent, as a list, then Create. Read-only mode
 * and a protected VMID block it here as well as on the server.
 */
export function ReviewSheet({
  open,
  onClose,
  title,
  vmid,
  items,
  node,
  createLabel,
  taskLabel,
  send,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  vmid: number | undefined;
  items: KeyValueItem[];
  node: string;
  createLabel: string;
  taskLabel: string;
  send: () => Promise<unknown>;
}) {
  const me = useSession();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    if (open) setError(undefined);
  }, [open]);
  const block = mutationBlock(me, vmid);
  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await runTask(taskLabel, send, { rethrow: true });
      onClose();
      void navigate("/guests", { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      pad="none"
      title={title}
      subtitle={`on ${node}`}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Back
          </Button>
          <Button variant="primary" full loading={busy} disabled={!!block || vmid === undefined} onClick={() => void create()}>
            {createLabel}
          </Button>
        </div>
      }
    >
      {(block || error) && (
        <div className="space-y-3 px-gutter pb-3">
          {block && <Notice tone="blocked">{block}</Notice>}
          {error && <Notice tone="warn" copyable>{error}</Notice>}
        </div>
      )}
      <KeyValue className="border-y border-line" items={items} />
    </BottomSheet>
  );
}

/** Scroll to the first field error after a failed review. */
export function scrollToFirstError() {
  requestAnimationFrame(() => document.querySelector('main [role="alert"], main [aria-invalid="true"]')?.scrollIntoView({ block: "center", behavior: "smooth" }));
}
