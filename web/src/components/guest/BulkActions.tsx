import { useQueries } from "@tanstack/react-query";
import { Check, DatabaseBackup, Play, Power, RotateCw, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import {
  BACKUP_MODES,
  backupRequests,
  backupStorages,
  hasProtected,
  listGuests,
  planBulk,
  sendInOrder,
  skipReason,
  type BackupMode,
  type BulkAction,
  type BulkPlan,
  type Listed,
  type Skipped,
} from "../../lib/bulk.ts";
import { cx } from "../../lib/cx.ts";
import { formatBytes } from "../../lib/format.ts";
import { guestKeys, type NodeStorage } from "../../lib/guest-queries.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, isRunning, runPowerAction } from "../../lib/guests.ts";
import { getHostId } from "../../lib/host.ts";
import { isGuest, type AuthedMe, type ClusterResource, type GuestResource } from "../../lib/pve-types.ts";
import { qk, queryClient } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { toast } from "../../lib/toast.ts";
import { setBarInset } from "../console/bar-inset.ts";
import { BottomSheet, Button, IconButton, Select } from "../ui/index.ts";
import { Notice } from "./shared.tsx";

const ACTIONS: { action: BulkAction; label: string; icon: ReactNode }[] = [
  { action: "start", label: "Start", icon: <Play size={16} aria-hidden /> },
  { action: "shutdown", label: "Shut down", icon: <Power size={16} aria-hidden /> },
  { action: "reboot", label: "Reboot", icon: <RotateCw size={16} aria-hidden /> },
  { action: "stop", label: "Stop", icon: <Square size={16} aria-hidden /> },
  { action: "backup", label: "Back up", icon: <DatabaseBackup size={16} aria-hidden /> },
];
const verbOf = (a: BulkAction) => ACTIONS.find((x) => x.action === a)!.label;
const count = (n: number) => `${n} ${n === 1 ? "guest" : "guests"}`;
const idOf = (g: Pick<Listed, "type" | "vmid">) => `${GUEST_KIND[g.type].short} ${g.vmid}`;

/** What happens, for several guests. One guest gets the single-guest wording. */
const SEVERAL: Record<BulkAction, string | undefined> = {
  start: undefined,
  shutdown: "Each guest OS is asked to power off cleanly. Services on them stop until you start them again.",
  reboot: "Each guest is shut down cleanly and started again. Services on them are unavailable meanwhile.",
  stop: "This is like pulling the power cord: each guest is killed immediately and unsaved data may be lost.",
  backup: undefined,
};

function message(action: BulkAction, n: number): string | undefined {
  if (action === "start") return n === 1 ? "The guest is booted." : "The guests are booted in this order, without waiting for one to finish before the next.";
  return (n === 1 && POWER_ACTIONS.find((a) => a.action === action)?.confirm) || SEVERAL[action];
}

/** The guests as the shared poll has them this very moment (not as last rendered). */
const latestGuests = (): GuestResource[] => queryClient.getQueryData<ClusterResource[]>(qk.resources)?.filter(isGuest) ?? [];

interface Pending {
  action: BulkAction;
  listed: Listed[];
  approved: ReadonlySet<string>;
  /** The host the dialog was opened on: nothing is sent to any other. */
  host: string | null;
}

export interface BulkActionsProps {
  /** Every guest of the host, live. */
  guests: GuestResource[];
  /** The selected rows, all of them on screen, in table order. */
  selected: GuestResource[];
  /** Ids of the rows on screen. */
  visible: ReadonlySet<string>;
  me: AuthedMe | undefined;
  showNode: boolean;
  onClear: () => void;
  /** After an action: the ids that stay selected (those it did not work for). */
  onDone: (keep: string[]) => void;
}

/** The floating bar for the selected guests, and the dialog every bulk action asks with. */
export default function BulkActions({ guests, selected, visible, me, showNode, onClear, onDone }: BulkActionsProps) {
  const [pending, setPending] = useState<Pending | undefined>();
  const n = selected.length;

  const open = (action: BulkAction) => {
    const listed = listGuests(selected);
    const approved = new Set(planBulk(action, listed, guests, me, { visible }).act.map((g) => g.id));
    setPending({ action, listed, approved, host: getHostId() });
  };

  // Escape clears, unless something else is there to close or a field is being typed in.
  useEffect(() => {
    if (n === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"],dialog[open]')) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || t.matches("textarea,select,input:not([type=checkbox])"))) return;
      onClear();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [n, onClear]);

  // The task dock and toasts float above the bar; the page gets the same room below the table.
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!bar) return;
    const report = () => {
      setHeight(bar.offsetHeight);
      // From the window's bottom: below desktop width the bar sits above the tab bar.
      setBarInset(window.innerHeight - bar.getBoundingClientRect().top);
    };
    const ro = new ResizeObserver(report);
    ro.observe(bar);
    report();
    return () => {
      ro.disconnect();
      setHeight(0);
      setBarInset(0);
    };
  }, [bar]);

  return (
    <>
      {n > 0 && (
        <>
          <div style={{ height }} aria-hidden />
          <div
            ref={setBar}
            className="pointer-events-none fixed bottom-[calc(var(--spacing-nav-outer)+var(--sab)+8px)] right-0 left-0 z-30 flex justify-center px-gutter wide:bottom-0 wide:left-[calc(var(--rail)+var(--sal))] wide:pb-[calc(var(--sab)+1rem)]"
          >
            <div
              role="region"
              aria-label="Bulk actions"
              className="pointer-events-auto flex max-w-full animate-pop-in flex-wrap items-center justify-center gap-1.5 rounded-card border border-line-strong bg-surface px-3 py-2 shadow-pop wide:gap-2 wide:pl-4 wide:pr-2"
            >
              <span className="num mr-2 text-sm font-medium" role="status">
                {n} selected
              </span>
              {ACTIONS.map((a) => {
                const off = !selected.some((g) => !skipReason(a.action, g, me));
                return (
                  <Button
                    key={a.action}
                    size="sm"
                    variant={a.action === "stop" ? "danger-soft" : "secondary"}
                    icon={a.icon}
                    disabled={off}
                    title={off ? (me?.readOnly ? "The server is in read-only mode" : "None of the selected guests can do this now") : undefined}
                    onClick={() => open(a.action)}
                  >
                    {a.label}
                  </Button>
                );
              })}
              <IconButton label="Clear selection" icon={<X size={18} />} className="size-9" onClick={onClear} />
            </div>
          </div>
        </>
      )}
      <BulkDialog pending={pending} guests={guests} visible={visible} me={me} showNode={showNode} onClose={() => setPending(undefined)} onDone={onDone} />
    </>
  );
}

function GuestLines({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="num mb-1.5 text-13 font-medium text-fg-2">{title}</div>
      {/* Long lists scroll in place; focusable so the keyboard can scroll them. */}
      <ul tabIndex={0} aria-label={title} className="max-h-52 divide-y divide-line overflow-y-auto rounded-control border border-line bg-surface-2">
        {children}
      </ul>
    </div>
  );
}

function GuestLine({ g, note }: { g: Listed | Skipped; note?: string }) {
  return (
    <li className="flex min-h-9 items-center gap-3 px-3 py-1.5 text-sm">
      <span className="min-w-0 flex-1 break-words font-medium">{g.name}</span>
      <span className="num shrink-0 text-13 text-fg-2">{idOf(g)}</span>
      {note && <span className="shrink-0 text-13 text-fg-2">{note}</span>}
    </li>
  );
}

function BulkDialog({
  pending,
  guests,
  visible,
  me,
  showNode,
  onClose,
  onDone,
}: Pick<BulkActionsProps, "guests" | "visible" | "me" | "showNode" | "onDone"> & { pending: Pending | undefined; onClose: () => void }) {
  // Keep the content while the sheet animates out.
  const last = useRef(pending);
  if (pending) last.current = pending;
  const p = pending ?? last.current;

  /** The plan being carried out: frozen, so the lists do not move while requests go out. */
  const [running, setRunning] = useState<BulkPlan | undefined>();
  const [mode, setMode] = useState<BackupMode>("snapshot");
  const [storage, setStorage] = useState("");

  const live = useMemo(
    () => (p ? planBulk(p.action, p.listed, guests, me, { visible, approved: p.approved }) : undefined),
    [p, guests, me, visible],
  );
  const plan = running ?? live;
  const backup = p?.action === "backup";

  const nodes = backup ? [...new Set(plan?.act.map((g) => g.node))].sort() : [];
  const lists = useQueries({
    queries: nodes.map((node) => ({
      queryKey: guestKeys.nodeStorages(node),
      queryFn: ({ signal }: { signal: AbortSignal }) => pve.get<NodeStorage[]>(pvePath("nodes", node, "storage"), undefined, signal),
      enabled: !!pending,
      staleTime: 30_000,
    })),
  });
  const loaded = nodes.length > 0 && lists.every((q) => q.data);
  const storageError = lists.find((q) => !q.data && q.isError)?.error;
  const storages = loaded ? backupStorages(lists.map((q) => q.data!)) : [];
  // A shared storage first: it survives the node, and one choice serves every node.
  const first = (storages.find((s) => s.shared) ?? storages[0])?.storage;

  useEffect(() => {
    if (!pending) return;
    setRunning(undefined);
    setMode("snapshot");
    setStorage("");
  }, [pending]);
  // Fill the storage in once; never swap the user's choice for another one behind their back.
  useEffect(() => {
    if (pending && first) setStorage((cur) => cur || first);
  }, [pending, first]);

  if (!p || !plan) return null;

  const n = plan.act.length;
  const verb = verbOf(p.action);
  const locked = backup && hasProtected(plan.act, me);
  const sendMode: BackupMode = locked ? "snapshot" : mode;
  const up = plan.act.filter(isRunning).length;
  const interrupts = backup && sendMode !== "snapshot" && up > 0;
  const usable = storages.some((s) => s.storage === storage);
  const ready = n > 0 && (!backup || usable);
  const label = `${interrupts ? `${sendMode === "stop" ? "Stop" : "Suspend"} and back up` : verb} ${n > 0 ? count(n) : "guests"}`;
  const text = message(p.action, n);

  const confirm = async () => {
    if (running || !ready) return;
    // Computed again now: a guest that stopped being eligible is left alone, none is added.
    const now = planBulk(p.action, p.listed, latestGuests(), me, { visible, approved: p.approved });
    if (now.act.length === 0 || (backup && now.act.some((g) => !nodes.includes(g.node)))) return;
    setRunning(now);
    const stillHere = () => getHostId() === p.host;
    /** id -> why it did not happen */
    const notDone = new Map<string, string>();
    let unsent = 0;

    if (p.action === "backup") {
      const requests = backupRequests(now.act, storage, mode, me);
      const result = await sendInOrder(
        requests,
        async (r) => {
          const what = r.guests.length === 1 ? guestName(r.guests[0]!) : count(r.guests.length);
          const upid = await runTask(`Back up ${what}${requests.length > 1 ? ` on ${r.node}` : ""}`, () =>
            pve.post<string>(pvePath("nodes", r.node, "vzdump"), r.body),
          );
          if (upid === undefined) for (const g of r.guests) notDone.set(g.id, "refused");
          return upid !== undefined;
        },
        stillHere,
      );
      unsent = result.unsent.reduce((sum, r) => sum + r.guests.length, 0);
    } else {
      const action = p.action;
      const result = await sendInOrder(
        now.act,
        async (listed) => {
          // Looked up again for each: earlier requests take time, and the guest may have moved.
          const next = planBulk(action, listGuests([listed]), latestGuests(), me);
          const g = next.act[0];
          if (!g) {
            notDone.set(listed.id, next.skip[0]!.reason);
            return false;
          }
          const upid = await runPowerAction(g, action);
          if (upid === undefined) notDone.set(g.id, "refused");
          return upid !== undefined;
        },
        stillHere,
      );
      unsent = result.unsent.length;
    }

    if (unsent > 0) {
      toast(`${verb} stopped: you switched hosts`, { tone: "error", detail: `${unsent} of ${count(now.act.length)} not sent.` });
    } else if (notDone.size > 0) {
      const detail = now.act.filter((g) => notDone.has(g.id)).map((g) => `${guestName(g)} (${notDone.get(g.id)})`);
      toast(`${verb} failed for ${notDone.size} of ${count(now.act.length)}`, { tone: "error", detail: detail.join(", ") });
    }
    setRunning(undefined);
    onClose();
    onDone([...notDone.keys()]);
  };

  return (
    <BottomSheet
      open={!!pending}
      onClose={onClose}
      locked={!!running}
      title={`${verb} ${n > 0 ? count(n) : "guests"}?`}
      footer={
        <div className="flex gap-3">
          <Button onClick={onClose} disabled={!!running} data-autofocus>
            Cancel
          </Button>
          <Button
            variant={p.action === "start" || (backup && !interrupts) ? "primary" : "danger"}
            full
            loading={!!running}
            disabled={!ready}
            onClick={() => void confirm()}
          >
            {label}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {text && <p className="text-sm leading-relaxed text-fg-2">{text}</p>}
        {n > 0 ? (
          <GuestLines title={`${verb} (${n})`}>
            {plan.act.map((g) => (
              <GuestLine key={g.id} g={{ id: g.id, vmid: g.vmid, type: g.type, name: guestName(g) }} note={backup && showNode ? g.node : undefined} />
            ))}
          </GuestLines>
        ) : (
          <Notice tone="blocked">None of the listed guests can be acted on any more.</Notice>
        )}
        {plan.skip.length > 0 && (
          <GuestLines title={`Skipped (${plan.skip.length})`}>
            {plan.skip.map((s) => (
              <GuestLine key={s.id} g={s} note={s.reason} />
            ))}
          </GuestLines>
        )}
        {backup && n > 0 && (
          <>
            {storageError !== undefined ? (
              <Notice tone="warn" copyable>
                Could not list the storages: {errorMessage(storageError)}{" "}
                <button type="button" className="font-medium underline" onClick={() => lists.forEach((q) => void q.refetch())}>
                  Retry
                </button>
              </Notice>
            ) : loaded && storages.length === 0 ? (
              <Notice tone="warn">
                {nodes.length > 1
                  ? `No storage accepts backups on all of ${nodes.join(", ")}. Select guests of one node, or enable the "backup" content type on a shared storage.`
                  : `No storage on ${nodes[0]} accepts backups. Enable the "backup" content type on one first.`}
              </Notice>
            ) : (
              <Select
                label="Storage"
                value={usable ? storage : ""}
                onChange={setStorage}
                options={[
                  ...(usable ? [] : [{ value: "", label: loaded ? "Choose a storage" : "Loading storages…", disabled: true }]),
                  ...storages.map((s) => ({
                    value: s.storage,
                    label: `${s.storage}${s.avail !== undefined ? ` (${formatBytes(s.avail)} free)` : ""}`,
                  })),
                ]}
              />
            )}
            {locked && (
              <Notice>
                A selected guest is protected on the server (PROTECTED_VMIDS), so all of them are backed up in snapshot mode, without
                downtime.
              </Notice>
            )}
            <fieldset disabled={!!running}>
              <legend className="mb-1.5 text-13 font-medium text-fg-2">Mode</legend>
              <div className="divide-y divide-line overflow-hidden rounded-control border border-line-strong bg-surface-2">
                {BACKUP_MODES.map((x) => {
                  const refused = locked && x.value !== "snapshot";
                  const on = sendMode === x.value;
                  return (
                    <label
                      key={x.value}
                      className={cx(
                        "relative flex min-h-13 cursor-pointer items-center gap-3 px-3 py-2 has-focus-visible:bg-surface-3",
                        refused && "cursor-default opacity-45",
                      )}
                    >
                      <input
                        type="radio"
                        name="bulk-backup-mode"
                        className="absolute opacity-0"
                        checked={on}
                        disabled={refused}
                        onChange={() => setMode(x.value)}
                      />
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
                    </label>
                  );
                })}
              </div>
            </fieldset>
            {interrupts && (
              <Notice tone="warn">
                {up === 1 ? "1 running guest is" : `${up} running guests are each`}{" "}
                {sendMode === "stop"
                  ? "shut down while being backed up, then started again. Services are unavailable meanwhile."
                  : "paused while the data is copied, and will not respond meanwhile."}
              </Notice>
            )}
            <p className="text-13 leading-snug text-fg-2">
              {nodes.length > 1 ? `One backup task per node (${nodes.join(", ")}).` : "One backup task for all of them."} ZSTD compression.
              Older backups are not pruned.
            </p>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
