/** Building blocks shared by the New container and New VM pages. */
import { Cpu, HardDrive, MemoryStick, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { useNavigate } from "react-router";
import { errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatPercent } from "../../lib/format.ts";
import { useNextVmid } from "../../lib/guest-queries.ts";
import { scrollMotion, useDesk } from "../../lib/media.ts";
import { mutationBlock, useGuests, useNodeStatus, useSession } from "../../lib/queries.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { toNum } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { useMeasuredBar } from "../console/bar-inset.ts";
import { BottomSheet, Button, Card, Gap, KeyValue, Meta, Section, Select, StatusDot, TextField, SheetFooter } from "../ui/index.ts";
import type { KeyValueItem, UsageLevel } from "../ui/index.ts";
import { diskSizeError, fitsGiB } from "./create.ts";
import { formatMiB, memoryPresets, memoryUnit, stepMemory } from "./resources.ts";
import { vmidError } from "./restore.ts";
import { Notice } from "./shared.tsx";
import { dropDraft, readDraft, useDraftField } from "../../lib/drafts.ts";
import type { DraftForm } from "../../lib/drafts.ts";
import { Stepper } from "./Stepper.tsx";

/** A titled card of form fields. `id` is where the quick-jump strip scrolls to. */
export function FormSection({ id, title, children }: { id: string; title: ReactNode; children: ReactNode }) {
  return (
    <div id={id} className="scroll-mt-32">
      <Section title={title}>
        <Card className="space-y-4">{children}</Card>
      </Section>
    </div>
  );
}

/** Two fields that belong together: side by side at `desk:`, one under the other below it. */
export function Pair({ children }: { children: ReactNode }) {
  return <div className="space-y-4 desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-5 desk:gap-y-4 desk:space-y-0">{children}</div>;
}

/** The form, and at `desk:` a panel beside it that stays in view: what will be made, whether the
 *  host has room for it, and the button. `aside` is left out below that width. */
export function CreateLayout({ aside, action, children }: { aside: ReactNode; action: ReactNode; children: ReactNode }) {
  const desk = useDesk();
  return (
    <div className="desk:mx-auto desk:flex desk:max-w-[72rem] desk:items-start desk:gap-6">
      {/* A mouse cannot swipe the steppers' quick values, so here they wrap. */}
      <div className="min-w-0 desk:flex-1 desk:[&_[aria-label='Quick_values']]:flex-wrap">{children}</div>
      {desk && (
        <aside
          aria-label="Summary"
          className="sticky top-[calc(var(--spacing-header)+var(--sat)+1.25rem)] flex max-h-[calc(100dvh-var(--spacing-header)-var(--sat)-2.5rem)] w-[22rem] shrink-0 flex-col"
        >
          {/* What does not fit a short window scrolls; the button never leaves. */}
          {/* The scrollbar lies beside the cards, in the page's margin: they stay as wide as the
              button, whether or not there is one. */}
          <div className="@container flex min-h-0 flex-col">
            <div className="-mr-2.5 min-h-0 overflow-y-auto [scrollbar-gutter:stable]">
              <div className="pr-[max(0px,calc(100%-100cqw))]">{aside}</div>
            </div>
          </div>
          {action}
        </aside>
      )}
    </div>
  );
}

/** What the form would make, one short line each. */
export function CreateSummary({ items }: { items: KeyValueItem[] }) {
  return (
    <Section title="To be created">
      <Card pad="none">
        {/* The value's box keeps its place as the value arrives. */}
        <KeyValue items={items.map((it) => ({ ...it, grow: true }))} />
      </Card>
    </Section>
  );
}

export interface CreatePreset {
  id: string;
  title: string;
  /** Concise resource summary, e.g. ["2 cores", "2 GiB", "32 GiB"]. */
  spec: readonly string[];
  /** Optional short tag like "UEFI + TPM" or "512 MiB swap". */
  note?: string | undefined;
}

/** Quick preset cards that fill sensible resource and OS defaults in one tap. */
export function PresetStrip({
  presets,
  activeId,
  onSelect,
}: {
  presets: readonly CreatePreset[];
  activeId?: string | undefined;
  onSelect: (id: string) => void;
}) {
  const three = presets.length === 3;
  return (
    <Section title="Quick presets">
      <div className={cx("grid gap-2", three ? "grid-cols-3" : "grid-cols-2 sm:grid-cols-4")} role="group" aria-label="Quick presets">
        {presets.map((p) => {
          const active = p.id === activeId;
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(p.id)}
              className={cx(
                "pressable flex min-h-touch min-w-0 flex-col items-start justify-start gap-1 rounded-card border p-2.5 text-left transition-colors sm:p-3",
                active ? "border-accent bg-accent-soft" : "border-line bg-surface",
              )}
            >
              <span className={cx("text-14 font-semibold leading-snug", active ? "text-accent" : "text-fg")}>{p.title}</span>
              {/* Three across is narrow on a phone: one part of the spec per line. */}
              <span className="num text-xs leading-snug text-fg-2">
                {three
                  ? p.spec.map((part, i) => (
                      <span key={part} className="block sm:inline">
                        {i > 0 && <span className="hidden sm:inline"><Gap /></span>}
                        {part}
                      </span>
                    ))
                  : <Meta items={p.spec} />}
              </span>
              {p.note && <span className="num text-2xs leading-tight text-fg-2">{p.note}</span>}
            </button>
          );
        })}
      </div>
    </Section>
  );
}

const HEADROOM_FILL: Record<UsageLevel, string> = { normal: "bg-accent", warn: "bg-warn", crit: "bg-err" };
const HEADROOM_TEXT: Record<UsageLevel, string> = { normal: "text-fg", warn: "text-warn", crit: "text-err" };

function StackedBar({
  label,
  currentRatio,
  plannedRatio,
  level,
}: {
  label: string;
  currentRatio: number | undefined;
  plannedRatio: number | undefined;
  level: UsageLevel;
}) {
  const known = currentRatio !== undefined && plannedRatio !== undefined;
  const curPct = known ? Math.min(100, Math.max(0, currentRatio * 100)) : 0;
  const totalPct = known ? Math.min(100, Math.max(curPct, plannedRatio * 100)) : 0;
  const addPct = Math.max(0, totalPct - curPct);
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? Math.round(Math.min(100, plannedRatio * 100)) : undefined}
      aria-valuetext={known ? formatPercent(plannedRatio, 0) : "unknown"}
      className="flex h-2 w-full overflow-hidden rounded-full bg-track"
    >
      {curPct > 0 && (
        <div
          className="h-full bg-fg-3 transition-[width] duration-300 ease-out"
          style={{ width: `${Math.max(1.5, curPct)}%` }}
        />
      )}
      {addPct > 0 && (
        <div
          className={cx("h-full transition-[width] duration-300 ease-out", HEADROOM_FILL[level])}
          style={{ width: `${Math.max(2, addPct)}%` }}
        />
      )}
    </div>
  );
}

/** Live host capacity preview: shows how the planned guest fits into current RAM, storage, and CPU threads. */
export function HostHeadroom({
  node,
  cores,
  memoryMiB,
  storage,
  diskGiB,
  extraGiB = 0,
}: {
  node: string | undefined;
  cores: number;
  memoryMiB: number;
  storage: NodeStorage | undefined;
  diskGiB: number;
  /** Extra GiB (EFI/TPM volumes) added on top of the main disk. */
  extraGiB?: number;
}) {
  const status = useNodeStatus(node).data;

  const memTotal = status?.memory?.total;
  const memUsed = status?.memory?.used;
  const plannedMemBytes = memoryMiB * 1024 ** 2;
  const memCurRatio = memTotal && memTotal > 0 && memUsed !== undefined ? memUsed / memTotal : undefined;
  const memProjBytes = memUsed !== undefined ? memUsed + plannedMemBytes : undefined;
  const memProjRatio = memTotal && memTotal > 0 && memProjBytes !== undefined ? memProjBytes / memTotal : undefined;
  const memRemaining = memTotal !== undefined && memProjBytes !== undefined ? memTotal - memProjBytes : undefined;
  const memLevel: UsageLevel =
    memProjRatio === undefined ? "normal" : memProjRatio > 1 ? "crit" : memProjRatio >= 0.85 ? "warn" : "normal";

  const totalDiskGiB = diskGiB + extraGiB;
  const plannedDiskBytes = totalDiskGiB * 1024 ** 3;
  const stTotal = toNum(storage?.total);
  const stAvail = toNum(storage?.avail);
  const stUsed = toNum(storage?.used) ?? (stTotal !== undefined && stAvail !== undefined ? Math.max(0, stTotal - stAvail) : undefined);
  const stCurRatio = stTotal && stTotal > 0 && stUsed !== undefined ? stUsed / stTotal : undefined;
  const stProjRatio = stTotal && stTotal > 0 && stUsed !== undefined ? (stUsed + plannedDiskBytes) / stTotal : undefined;
  const stAfter = stAvail !== undefined ? stAvail - plannedDiskBytes : undefined;
  const stLevel: UsageLevel =
    stAfter !== undefined && stAfter < 0
      ? "crit"
      : (stProjRatio !== undefined && stProjRatio >= 0.85) || (stAfter !== undefined && stAfter < 2 * 1024 ** 3)
        ? "warn"
        : "normal";

  const hostCpus = status?.cpuinfo?.cpus;
  const cpuTight = hostCpus !== undefined && cores >= hostCpus;

  return (
    <Section title="Host headroom">
      <Card className="space-y-3.5">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-baseline gap-2">
            <MemoryStick size={14} className="shrink-0 self-center text-fg-2" aria-hidden />
            <span className="text-14 font-medium">Host RAM</span>
            <span className="num text-xs text-fg-3">+{formatMiB(memoryMiB)}</span>
            <span className={cx("num ml-auto flex min-w-[4ch] shrink-0 items-center justify-end gap-1 text-14 font-semibold", HEADROOM_TEXT[memLevel])}>
              {memLevel !== "normal" && (
                <TriangleAlert size={13} className="self-center" aria-label={memLevel === "crit" ? "exceeds host memory" : "high memory usage"} />
              )}
              {memProjRatio !== undefined ? <span key="known">{formatPercent(memProjRatio, 0)}</span> : "..."}
            </span>
          </div>
          <StackedBar label="Host RAM with planned guest" currentRatio={memCurRatio} plannedRatio={memProjRatio} level={memLevel} />
          <div className="num mt-1.5 flex justify-between gap-3 text-xs text-fg-2">
            <span className="truncate">
              {memUsed !== undefined && memTotal !== undefined
                ? `${formatBytes(memUsed)} used of ${formatBytes(memTotal)}`
                : "Checking host memory..."}
            </span>
            {memRemaining !== undefined && (
              <span className={cx("shrink-0", memLevel !== "normal" && HEADROOM_TEXT[memLevel])}>
                {memRemaining >= 0 ? `${formatBytes(memRemaining)} free after` : `${formatBytes(-memRemaining)} over total`}
              </span>
            )}
          </div>
        </div>

        <div className="min-w-0 border-t border-line pt-3">
          <div className="mb-1.5 flex items-baseline gap-2">
            <HardDrive size={14} className="shrink-0 self-center text-fg-2" aria-hidden />
            <span className="min-w-0 truncate text-14 font-medium">{storage?.storage ?? "Storage"}</span>
            {storage?.type && <span className="shrink-0 text-xs text-fg-3">{storage.type}</span>}
            {/* Once the storage is named: before it, this would move when the name arrives. */}
            {storage && <span className="num shrink-0 text-xs text-fg-3">+{totalDiskGiB} GiB</span>}
            <span className={cx("num ml-auto flex min-w-[4ch] shrink-0 items-center justify-end gap-1 text-14 font-semibold", HEADROOM_TEXT[stLevel])}>
              {stLevel !== "normal" && (
                <TriangleAlert size={13} className="self-center" aria-label={stLevel === "crit" ? "not enough storage space" : "low storage space"} />
              )}
              {stProjRatio !== undefined ? <span key="known">{formatPercent(stProjRatio, 0)}</span> : "..."}
            </span>
          </div>
          {storage && stTotal !== undefined ? (
            <>
              <StackedBar label="Selected storage with planned disk" currentRatio={stCurRatio} plannedRatio={stProjRatio} level={stLevel} />
              <div className="num mt-1.5 flex justify-between gap-3 text-xs text-fg-2">
                <span className="truncate">
                  {stUsed !== undefined ? `${formatBytes(stUsed)} used of ${formatBytes(stTotal)}` : formatBytes(stTotal)}
                </span>
                {stAfter !== undefined && (
                  <span className={cx("shrink-0", stLevel !== "normal" && HEADROOM_TEXT[stLevel])}>
                    {stAfter >= 0 ? `${formatBytes(stAfter)} free after` : `Short by ${formatBytes(-stAfter)}`}
                  </span>
                )}
              </div>
            </>
          ) : (
            <>
              {/* The height of the bar and the line under it. */}
              <div className="h-2" aria-hidden />
              <p className="mt-1.5 text-xs text-fg-3">Pick a storage to preview remaining disk space.</p>
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line pt-3 text-13">
          <span className="inline-flex items-center gap-1.5 text-fg-2">
            <Cpu size={14} aria-hidden />
            CPU cores
          </span>
          <span className={cx("num inline-flex items-center gap-1 font-medium", cpuTight ? "text-warn" : "text-fg")}>
            {cpuTight && <TriangleAlert size={13} aria-label="uses all host threads" />}
            {cores} {cores === 1 ? "core" : "cores"}
            {hostCpus !== undefined ? (
              ` of ${hostCpus} ${hostCpus === 1 ? "thread" : "threads"}`
            ) : (
              <span className="invisible -ml-1" aria-hidden>
                &nbsp;of 16 threads
              </span>
            )}
          </span>
        </div>
      </Card>
    </Section>
  );
}

export interface JumpSection {
  id: string;
  label: string;
  status: "ok" | "error" | "incomplete";
}

/** Sticky section progress and quick-jump strip rendered in `Page.toolbar`. */
export function FormJumpStrip({ sections }: { sections: readonly JumpSection[] }) {
  const [activeId, setActiveId] = useState<string>(() => sections[0]?.id ?? "");

  useEffect(() => {
    const ids = sections.map((s) => s.id);
    if (ids.length === 0) return;

    const update = () => {
      const header = document.querySelector<HTMLElement>("[data-page-header]");
      const threshold = (header?.getBoundingClientRect().height ?? 100) + 32;
      let current = ids[0]!;
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= threshold) current = id;
      }
      setActiveId((prev) => (prev === current ? prev : current));
    };

    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update, { passive: true });
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [sections]);

  const jumpTo = (id: string) => {
    setActiveId(id);
    document.getElementById(id)?.scrollIntoView({ behavior: scrollMotion(), block: "start" });
  };

  return (
    <nav
      aria-label="Form sections"
      className="no-scrollbar flex touch-pan-x items-center gap-1.5 overflow-x-auto px-gutter py-1.5 desk:px-4"
    >
      {sections.map((s) => {
        const active = s.id === activeId;
        return (
          <button
            key={s.id}
            type="button"
            aria-current={active ? "location" : undefined}
            onClick={() => jumpTo(s.id)}
            className={cx(
              "tap-area inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-13 font-medium transition-colors",
              active
                ? "border-accent bg-accent-soft text-accent"
                : s.status === "error"
                  ? "border-err bg-err-soft text-err"
                  : "border-line bg-surface text-fg-2 hover:bg-surface-2 hover:text-fg",
            )}
          >
            {/* A mark only where something is left to do: a ring to fill in, a triangle to fix. */}
            {s.status !== "ok" && (
              <StatusDot
                tone={s.status === "error" ? "err" : "off"}
                size={8}
                status={s.status === "error" ? "needs attention" : "incomplete"}
              />
            )}
            {s.label}
          </button>
        );
      })}
    </nav>
  );
}

/** The new VMID: prefilled from `cluster/nextid` until edited, checked against the cluster. */
export function useNewVmid(form: DraftForm) {
  const guests = useGuests();
  const used = useMemo(() => (guests.data ?? []).map((g) => g.vmid), [guests.data]);
  const next = useNextVmid(true);
  // Only an id the user typed is kept; the suggestion is asked for again.
  const [text, keepText, setText] = useDraftField(form, "vmid", "");
  const [touched, setTouched] = useState(() => readDraft(form, "vmid") !== undefined);
  useEffect(() => {
    if (!touched && next.data !== undefined) setText(String(next.data));
  }, [touched, next.data]);
  const error = vmidError(text, used);
  return {
    text,
    /** The suggestion is still on its way: the field is empty only until it comes. */
    loading: !touched && next.isPending,
    set: (v: string) => {
      setTouched(true);
      keepText(v);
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

/** "Start over" drops the draft and mounts the form anew. */
export function Restartable({ draft, Form }: { draft: DraftForm; Form: ComponentType<{ onStartOver: () => void }> }) {
  const [round, setRound] = useState(0);
  return (
    <Form
      key={round}
      onStartOver={() => {
        dropDraft(draft);
        setRound((n) => n + 1);
        window.scrollTo(0, 0);
      }}
    />
  );
}

/** Above a form that was brought back as it was left. */
export function DraftNote({ onStartOver }: { onStartOver: () => void }) {
  return (
    <p className="mb-3 px-1 text-13 text-fg-3">
      Filled in as you left it ·{" "}
      <button type="button" className="tap-area font-medium text-accent" onClick={onStartOver}>
        Start over
      </button>
    </p>
  );
}

/** The node's CPU count and RAM in MiB, for the stepper limits. */
export function useNodeLimits(node: string | undefined) {
  const status = useNodeStatus(node).data;
  const cpus = status?.cpuinfo?.cpus;
  const memMiB = status?.memory?.total ? Math.floor(status.memory.total / 1024 ** 2) : undefined;
  return {
    /** Room for the steppers while the host has not said. */
    cpus: cpus ?? 64,
    memMiB: memMiB ?? 1024 * 1024,
    // A non-breaking space until then: the line keeps its place and states no made-up size.
    cpuHint: cpus ? `The host has ${cpus} CPUs.` : "\u00a0",
    memHint: memMiB ? `The host has ${formatMiB(memMiB)} of RAM.` : "\u00a0",
  };
}

const MEM_MIN = 64;

export function CoresStepper({ value, onChange, max, hint }: { value: number; onChange: (v: number) => void; max: number; hint: ReactNode }) {
  return (
    <Stepper
      label="Cores"
      value={value}
      onChange={onChange}
      min={1}
      max={max}
      quick={[1, 2, 4, 8].filter((v) => v <= max).map((v) => ({ value: v, label: String(v) }))}
      hint={hint}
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
      unit={memoryUnit(value)}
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
    <Pair>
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
        max={65536}
        step={(v, dir) => (dir === 1 ? (v < 8 ? v + 1 : v < 64 ? v + 8 : v + 32) : v <= 8 ? v - 1 : v <= 64 ? v - 8 : v - 32)}
        format={(v) => `${v} GiB`}
        unit={{ suffix: "GiB" }}
        quick={[2, 8, 16, 32, 64].map((v) => ({ value: v, label: `${v} GiB` }))}
        error={diskSizeError(sizeGiB)}
      />
    </Pair>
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
        <SheetFooter onClose={onClose} busy={busy} cancelLabel="Back">
          <Button variant="primary" full loading={busy} disabled={!!block || vmid === undefined} onClick={() => void create()}>
            {createLabel}
          </Button>
        </SheetFooter>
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

/**
 * The way to the review step. Below the desktop width it is a bar above the tab bar with what
 * is about to be made, so the end of a long form is never a scroll away.
 */
export function CreateBar({ summary, invalid, disabled, onReview }: { summary: ReactNode; invalid: boolean; disabled: boolean; onReview: () => void }) {
  const desk = useDesk();
  const [setBar, height] = useMeasuredBar();

  const problem = invalid && (
    <span role="alert" className="text-err">
      Fix the marked fields first.
    </span>
  );
  if (desk) {
    return (
      <>
        <Button variant="primary" size="lg" full className="shrink-0" disabled={disabled} onClick={onReview}>
          Review
        </Button>
        {problem && <p className="mt-2 text-center text-13">{problem}</p>}
      </>
    );
  }
  return (
    <>
      <div style={{ height }} aria-hidden />
      <div
        ref={setBar}
        className="fixed inset-x-page bottom-[calc(var(--spacing-nav-outer)+var(--sab))] z-30 border-t border-line bg-surface px-gutter py-2.5 wide:bottom-0 wide:left-[calc(var(--rail)+var(--sal))] wide:pb-[calc(var(--sab)+0.625rem)]"
      >
        <div className="mx-auto flex max-w-page items-center gap-3">
          <p className="num min-w-0 flex-1 text-13 leading-snug text-fg-2">{problem || summary}</p>
          <Button variant="primary" className="min-w-28" disabled={disabled} onClick={onReview}>
            Review
          </Button>
        </div>
      </div>
    </>
  );
}

/** Scroll to the first field error after a failed review. */
export function scrollToFirstError() {
  requestAnimationFrame(() => document.querySelector('main [role="alert"], main [aria-invalid="true"]')?.scrollIntoView({ block: "center", behavior: scrollMotion() }));
}
