/** Edit sheets for guest hardware sizes: CPU + memory, and growing a disk. */
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, errorMessage, pve } from "../../lib/api.ts";
import { formatBytes, formatPercent } from "../../lib/format.ts";
import { guestApi } from "../../lib/guest-queries.ts";
import { useNodeStorages } from "../../lib/storage-queries.ts";
import type { GuestConfig, GuestRef } from "../../lib/guest-queries.ts";
import { isRunning } from "../../lib/guests.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { POLL_MS, useNodeStatus } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, MeterRow, Select, TextField, SheetFooter } from "../ui/index.ts";
import {
  STORAGE_WARN_AT,
  THIN,
  applyTiming,
  formFromConfig,
  formatMiB,
  growParam,
  memoryPresets,
  memoryUnit,
  parseGrowGiB,
  resizableDisks,
  resourceChanges,
  resourceErrors,
  stepMemory,
  totalCpus,
  usageAfterGrow,
  withMemory,
} from "./resources.ts";
import type { ResourceForm } from "./resources.ts";
import { Notice, staleConfig } from "./shared.tsx";
import { Stepper } from "./Stepper.tsx";

interface SheetProps {
  open: boolean;
  onClose: () => void;
  g: GuestResource;
  gref: GuestRef;
  cfg: GuestConfig;
  /** "atlas" and "VM 106" */
  subtitle: ReactNode;
  name: string;
  block: string | undefined;
}

/** Field errors from PVE (`ApiError.errors`) plus one message for the rest. */
function splitError(e: unknown, fields: readonly string[]): { fields: Record<string, string>; message?: string } {
  if (!(e instanceof ApiError) || !e.errors) return { fields: {}, message: errorMessage(e) };
  const out: Record<string, string> = {};
  const other: string[] = [];
  for (const [k, v] of Object.entries(e.errors)) {
    if (fields.includes(k)) out[k] = v.trim();
    else other.push(`${k}: ${v.trim()}`);
  }
  return other.length ? { fields: out, message: other.join(" ") } : { fields: out };
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" tabIndex={-1} className="select-text text-13 text-err">
      {children}
    </p>
  );
}

const MEM_MIN = 16;
const CPU_FALLBACK = 128;

// --- CPU and memory -------------------------------------------------------------------

export function EditResourcesSheet({ open, onClose, g, gref, cfg, subtitle, name, block }: SheetProps) {
  const type = gref.type;
  // Keep enabled while closed so host limits are ready when the sheet opens; poll only while open.
  const node = useNodeStatus(gref.node, undefined, { interval: open ? POLL_MS : false }).data;
  const limits = { cpus: node?.cpuinfo?.cpus, memMiB: node?.memory?.total ? Math.floor(node.memory.total / 1024 ** 2) : undefined };
  // Read once on opening: the form's changes and the digest belong to these values. Against
  // the polled configuration, a change made elsewhere would count as one of the user's.
  const [start, setStart] = useState(cfg);
  const [form, setForm] = useState<ResourceForm>(() => formFromConfig(type, cfg));
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useOnOpen(open, () => {
    setStart(cfg);
    setForm(formFromConfig(type, cfg));
    setServerErrors({});
    setMessage(undefined);
    setBusy(false);
  });

  const running = isRunning(g);
  const hotCpu = type === "qemu" && (start.vcpus !== undefined || applyTiming(type, true, start, "vcpus") === "now");
  const changes = useMemo(() => resourceChanges(type, start, form), [type, start, form]);
  const changedKeys = [...Object.keys(changes).filter((k) => k !== "delete"), ...String(changes.delete ?? "").split(",").filter(Boolean)];
  const errors = { ...resourceErrors(type, form, limits), ...serverErrors };
  const invalid = Object.keys(resourceErrors(type, form, limits)).length > 0;
  const later = running ? changedKeys.filter((k) => applyTiming(type, true, start, k) === "reboot") : [];
  const badge = (key: string) => (running ? (applyTiming(type, true, start, key) === "now" ? "applies now" : "after a reboot") : undefined);
  const set = (patch: Partial<ResourceForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    setServerErrors((e) => {
      const next = { ...e };
      for (const k of Object.keys(patch)) delete next[k];
      return next;
    });
  };

  const maxCpus = limits.cpus ?? CPU_FALLBACK;
  const maxMem = limits.memMiB ?? 1024 * 1024;
  const cpuTotal = totalCpus(type, form, limits);
  const coreMax = type === "qemu" ? Math.max(1, Math.floor(maxCpus / form.sockets)) : maxCpus;
  const memQuick = memoryPresets(maxMem, MEM_MIN).map((m) => ({ value: m, label: formatMiB(m) }));
  const disabled = !!block || busy;

  const save = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const label = later.length ? `${name}: saved, ${later.join(", ")} pending until reboot` : `${name}: resources saved`;
      const digest = typeof start.digest === "string" ? { digest: start.digest } : {};
      await runTask(label, () => pve.put(guestApi(gref, "config"), { ...changes, ...digest }), { rethrow: true });
      onClose();
    } catch (e) {
      const split = splitError(e, ["cores", "sockets", "vcpus", "cpulimit", "memory", "balloon", "swap"]);
      setServerErrors(split.fields);
      setMessage(split.message && (staleConfig(split.message) ?? split.message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      desktopMode="drawer"
      title="CPU and memory"
      subtitle={subtitle}
      footer={
        <SheetFooter onClose={onClose} busy={busy}>
          <Button variant="primary" full loading={busy} disabled={!!block || invalid || changedKeys.length === 0} onClick={() => void save()}>
            {changedKeys.length ? `Save ${changedKeys.length === 1 ? "change" : `${changedKeys.length} changes`}` : "No changes"}
          </Button>
        </SheetFooter>
      }
    >
      <div className="space-y-5">
        {block && <Notice tone="blocked">{block}</Notice>}
        {later.length > 0 && (
          <Notice tone="warn">
            {later.join(", ")} {later.length === 1 ? "is" : "are"} applied after a reboot of the VM. Until then {later.length === 1 ? "it shows" : "they show"} as pending
            on the Config tab.
          </Notice>
        )}

        <Stepper
          label={type === "qemu" ? "Cores per socket" : "Cores"}
          value={form.cores}
          onChange={(v) => set({ cores: v })}
          min={type === "qemu" ? 1 : 0}
          max={coreMax}
          format={(v) => (type === "lxc" && v === 0 ? "all host cores" : String(v))}
          quick={[...(type === "lxc" ? [0] : []), 1, 2, 4, 8].filter((v) => v <= coreMax).map((v) => ({ value: v, label: v === 0 ? "All" : String(v) }))}
          badge={badge("cores")}
          hint={limits.cpus ? `The host has ${limits.cpus} CPUs.` : undefined}
          error={errors.cores}
          disabled={disabled}
        />
        {type === "qemu" && (
          <Stepper
            label="Sockets"
            value={form.sockets}
            onChange={(v) => set({ sockets: v })}
            min={1}
            max={Math.max(1, Math.min(4, Math.floor(maxCpus / form.cores)))}
            badge={badge("sockets")}
            hint={`${cpuTotal} vCPUs in total.`}
            error={errors.sockets}
            disabled={disabled}
          />
        )}
        {hotCpu && (
          <Stepper
            label="vCPUs online"
            value={form.vcpus}
            onChange={(v) => set({ vcpus: v })}
            min={0}
            max={cpuTotal}
            format={(v) => (v === 0 ? `all ${cpuTotal}` : String(v))}
            badge={badge("vcpus")}
            hint="CPU hotplug is on: vCPUs can be added to the running VM up to cores × sockets."
            error={errors.vcpus}
            disabled={disabled}
          />
        )}
        <Stepper
          label="CPU limit"
          value={form.cpulimit}
          onChange={(v) => set({ cpulimit: v })}
          min={0}
          max={Math.min(128, cpuTotal)}
          step={0.5}
          format={(v) => (v === 0 ? "unlimited" : `${v} ${v === 1 ? "CPU" : "CPUs"}`)}
          unit={{ suffix: "CPUs", decimal: true, round: 0.01 }}
          quick={[0, 0.5, 1, 2, 4].filter((v) => v <= cpuTotal).map((v) => ({ value: v, label: v === 0 ? "Unlimited" : String(v) }))}
          badge={badge("cpulimit")}
          hint="CPU time the guest may use, in whole host CPUs."
          error={errors.cpulimit}
          disabled={disabled}
        />

        <Stepper
          label="Memory"
          value={form.memory}
          onChange={(v) => {
            setForm((f) => withMemory(f, v));
            setServerErrors(({ memory: _m, balloon: _b, ...rest }) => rest);
          }}
          min={MEM_MIN}
          max={maxMem}
          step={(v, dir) => stepMemory(v, dir, MEM_MIN, maxMem)}
          format={formatMiB}
          unit={memoryUnit(form.memory)}
          quick={memQuick}
          badge={badge("memory")}
          hint={limits.memMiB ? `The host has ${formatMiB(limits.memMiB)} of RAM.` : undefined}
          error={errors.memory}
          disabled={disabled}
        />
        {form.balloon !== undefined && (
          <Stepper
            label="Minimum memory (ballooning)"
            value={form.balloon}
            onChange={(v) => set({ balloon: v })}
            min={MEM_MIN}
            max={form.memory}
            step={(v, dir) => stepMemory(v, dir, MEM_MIN, form.memory)}
            format={formatMiB}
            unit={memoryUnit(form.balloon)}
            quick={[...memoryPresets(form.memory - 1, MEM_MIN), form.memory].map((m) => ({
              value: m,
              label: m === form.memory ? "= memory" : formatMiB(m),
            }))}
            badge={badge("balloon")}
            hint="The host may reclaim memory down to this when it runs short. Equal to the memory means no ballooning."
            error={errors.balloon}
            disabled={disabled}
          />
        )}
        {type === "lxc" && (
          <Stepper
            label="Swap"
            value={form.swap}
            onChange={(v) => set({ swap: v })}
            min={0}
            max={maxMem}
            step={(v, dir) => stepMemory(v, dir, 0, maxMem)}
            format={(v) => (v === 0 ? "none" : formatMiB(v))}
            unit={memoryUnit(form.swap)}
            quick={[0, 512, 1024, 2048, 4096].filter((v) => v <= maxMem).map((v) => ({ value: v, label: v === 0 ? "None" : formatMiB(v) }))}
            badge={badge("swap")}
            error={errors.swap}
            disabled={disabled}
          />
        )}
        {message && <ErrorText>{message}</ErrorText>}
      </div>
    </BottomSheet>
  );
}

// --- disk resize ----------------------------------------------------------------------

type Amount = "8" | "16" | "32" | "custom";
const AMOUNTS: { value: Amount; label: string }[] = [
  { value: "8", label: "+8 GiB" },
  { value: "16", label: "+16 GiB" },
  { value: "32", label: "+32 GiB" },
  { value: "custom", label: "Custom" },
];

export function ResizeDiskSheet({ open, onClose, gref, cfg, subtitle, name, block }: SheetProps) {
  const disks = useMemo(() => resizableDisks(gref.type, cfg), [gref.type, cfg]);
  const storages = useNodeStorages(gref.node).data;
  const [key, setKey] = useState("");
  const [amount, setAmount] = useState<Amount>("8");
  const [custom, setCustom] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [message, setMessage] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useOnOpen(open, () => {
    setKey(disks[0]?.key ?? "");
    setAmount("8");
    setCustom("");
    setFieldError(undefined);
    setMessage(undefined);
    setBusy(false);
  });

  const disk = disks.find((d) => d.key === key) ?? disks[0];
  const storage = storages?.find((s) => s.storage === disk?.storage);
  const parsed = amount === "custom" ? parseGrowGiB(custom) : { gib: Number(amount) };
  const gib = "gib" in parsed ? parsed.gib : undefined;
  const add = (gib ?? 0) * 1024 ** 3;
  const nowUse = usageAfterGrow(storage, 0);
  const after = usageAfterGrow(storage, add);
  const tooFull = after !== undefined && after > STORAGE_WARN_AT;
  const noRoom = storage?.avail !== undefined && !THIN.has(storage.type ?? "") && add > storage.avail;
  const addText = gib !== undefined ? (Number.isInteger(gib) ? `${gib} GiB` : formatBytes(add)) : "";
  const disabled = !!block || busy;

  const save = async () => {
    if (!disk || gib === undefined) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await runTask(`Grow ${disk.key} of ${name} by ${addText}`, () => pve.put(guestApi(gref, "resize"), { disk: disk.key, size: growParam(gib) }), {
        rethrow: true,
      });
      onClose();
    } catch (e) {
      const split = splitError(e, ["size", "disk"]);
      setFieldError(split.fields.size ?? split.fields.disk);
      setMessage(split.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      desktopMode="drawer"
      title="Grow a disk"
      subtitle={subtitle}
      footer={
        <SheetFooter onClose={onClose} busy={busy}>
          <Button
            variant={tooFull ? "danger" : "primary"}
            full
            loading={busy}
            disabled={!!block || !disk || gib === undefined || noRoom}
            onClick={() => void save()}
          >
            {tooFull ? "Grow anyway" : gib !== undefined ? `Grow +${addText}` : "Grow"}
          </Button>
        </SheetFooter>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        {disks.length === 0 ? (
          <p className="text-sm text-fg-2">This guest has no disk that can be resized here.</p>
        ) : (
          <>
            <Select
              label="Disk"
              value={disk?.key ?? ""}
              onChange={(v) => {
                setKey(v);
                setMessage(undefined);
                setFieldError(undefined);
              }}
              options={disks.map((d) => ({ value: d.key, label: `${d.key} · ${d.storage} · ${d.size ? formatBytes(d.bytes) : "size unknown"}` }))}
              disabled={disabled}
            />
            <div role="radiogroup" aria-label="Add" className="grid grid-cols-4 gap-1.5">
              {AMOUNTS.map((a) => (
                <button
                  key={a.value}
                  type="button"
                  role="radio"
                  aria-checked={amount === a.value}
                  disabled={disabled}
                  onClick={() => {
                    setAmount(a.value);
                    setFieldError(undefined);
                  }}
                  className={
                    "pressable num h-touch rounded-control border text-13 font-medium disabled:opacity-40 " +
                    (amount === a.value ? "border-accent bg-accent-soft text-accent" : "border-line bg-surface-2 text-fg-2")
                  }
                >
                  {a.label}
                </button>
              ))}
            </div>
            {amount === "custom" && (
              <TextField
                label="Add (GiB)"
                value={custom}
                onChange={(v) => {
                  setCustom(v);
                  setFieldError(undefined);
                }}
                inputMode="decimal"
                placeholder="e.g. 4 or 2.5"
                autoComplete="off"
                error={fieldError ?? (custom.trim() && "error" in parsed ? parsed.error : undefined)}
                trailing={<span className="pr-3 text-sm text-fg-3">GiB</span>}
                disabled={disabled}
              />
            )}
            {amount !== "custom" && fieldError && <ErrorText>{fieldError}</ErrorText>}

            {disk && (
              <dl className="num grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-control bg-surface-2 p-3 text-13">
                <dt className="text-fg-2">Now</dt>
                <dd className="text-right font-medium">{disk.bytes !== undefined ? formatBytes(disk.bytes) : "–"}</dd>
                <dt className="text-fg-2">After</dt>
                <dd className="text-right font-medium">{disk.bytes !== undefined && gib !== undefined ? formatBytes(disk.bytes + add) : "–"}</dd>
              </dl>
            )}

            {storage ? (
              <MeterRow
                label={storage.storage}
                hint={storage.type}
                value={after ?? nowUse}
                detail={`now ${formatPercent(nowUse, 0)} used${after !== undefined && gib !== undefined ? `, ${formatPercent(after, 0)} after` : ""}`}
                detailRight={storage.avail !== undefined ? `${formatBytes(storage.avail)} free` : undefined}
              />
            ) : (
              disk && <p className="text-13 text-fg-3">Free space of {disk.storage} is unknown.</p>
            )}
            {noRoom && <Notice tone="warn">{storage?.storage} has only {formatBytes(storage?.avail)} free: not enough for {addText}.</Notice>}
            {tooFull && !noRoom && (
              <Notice tone="warn">
                {storage?.storage} would be {formatPercent(after, 0)} full once the disk fills up. A full storage can freeze every guest on it.
                {THIN.has(storage?.type ?? "") && " It is thin-provisioned, so the space is only used as the guest writes data."}
              </Notice>
            )}
            <Notice>
              Disks can only grow; shrinking is not possible in Proxmox, so this cannot be undone.
              {gref.type === "qemu"
                ? " Afterwards, grow the partition and filesystem inside the VM."
                : " The container's filesystem is grown automatically."}
            </Notice>
            {message && <ErrorText>{message}</ErrorText>}
          </>
        )}
      </div>
    </BottomSheet>
  );
}
