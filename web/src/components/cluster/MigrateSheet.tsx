import { ArrowRightLeft, Check, Shield, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { pve, pvePath } from "../../lib/api.ts";
import { copiedBytes, isOnline, migrateBlockers, migrateParams, targetStorages } from "../../lib/cluster.ts";
import { useMigratePrecheck, useNodes } from "../../lib/cluster-queries.ts";
import { cx } from "../../lib/cx.ts";
import { formatBytes } from "../../lib/format.ts";
import { GUEST_KIND, guestName, isRunning } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, useSession, useStorages } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Gap, Select, Skeleton, StatusDot, TextField } from "../ui/index.ts";

/**
 * Move a guest to another node of the cluster. VMs that run migrate live; containers that run
 * do a restart migration (shut down, move, start again). The VM precheck
 * (`GET …/migrate`) names what blocks it: host devices, a local ISO, storages missing on the
 * target, HA rules. Protected guests and read-only servers are refused, as on the server.
 */
export function MigrateSheet({ guest, onClose }: { guest: GuestResource | undefined; onClose: () => void }) {
  const me = useSession();
  const last = useRef(guest);
  if (guest) last.current = guest;
  const g = guest ?? last.current;
  const open = !!guest;
  const nodes = useNodes() ?? [];
  const storages = useStorages().data ?? [];
  const precheck = useMigratePrecheck(open && g ? { node: g.node, type: g.type, vmid: g.vmid } : undefined);
  const [target, setTarget] = useState<string>();
  const [storage, setStorage] = useState("");
  const [timeout, setTimeoutS] = useState("180");
  const [busy, setBusy] = useState(false);

  // A fresh form each time the sheet opens for a guest.
  useEffect(() => {
    if (!open) return;
    setTarget(undefined);
    setStorage("");
    setTimeoutS("180");
  }, [open, g?.id]);

  const others = useMemo(() => nodes.filter((n) => n.node !== g?.node), [nodes, g?.node]);
  // Pick the only (or first allowed) online node when nothing is chosen yet.
  const p = precheck.data;
  useEffect(() => {
    if (!open || target) return;
    const candidates = others.filter((n) => isOnline(n) && (!p?.allowed || p.allowed.includes(n.node) || p.notAllowed[n.node]?.storages.length));
    if (candidates.length === 1) setTarget(candidates[0]?.node);
  }, [open, target, others, p]);

  if (!g) return null;
  const kind = GUEST_KIND[g.type];
  const running = isRunning(g);
  const block = mutationBlock(me, g.vmid);
  const storageOptions = target ? targetStorages(storages, target, g.type) : [];
  // Only a storage that exists on the chosen node counts (the select resets on a new node too).
  const chosenStorage = storageOptions.some((o) => o.storage === storage) ? storage : "";
  const check = migrateBlockers(g.type, running, target, p, { targetStorage: chosenStorage });
  const timeoutN = Number(timeout);
  const timeoutBad = g.type === "lxc" && running && !(Number.isInteger(timeoutN) && timeoutN >= 1 && timeoutN <= 3600);
  const precheckPending = g.type === "qemu" && precheck.isLoading;
  const canGo = !!target && !block && check.blockers.length === 0 && !timeoutBad && !precheckPending && !busy;
  const bytes = p ? copiedBytes(p) : 0;

  const mode =
    g.type === "qemu"
      ? running
        ? "Live migration: the VM keeps running while its memory is copied over."
        : "Offline migration: the VM is stopped, only its configuration and local disks move."
      : running
        ? "Restart migration: the container shuts down, moves, and starts again on the target. Containers cannot move live."
        : "Offline migration: the container is stopped, its configuration and local volumes move.";

  const submit = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const body = migrateParams(g.type, {
        target,
        running,
        targetStorage: chosenStorage,
        timeout: timeoutN,
        localDisks: !!p && p.localDisks.some((d) => !d.cdrom),
      });
      const result = await runTask(`Migrate ${guestName(g)} to ${target}`, () => pve.post<string>(pvePath("nodes", g.node, g.type, g.vmid, "migrate"), body));
      if (result !== undefined) onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title={`Migrate ${guestName(g)}`}
      subtitle={
        <span className="num">
          {kind.short} {g.vmid} on {g.node}<Gap />{running ? "running" : (g.status ?? "stopped")}
        </span>
      }
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" full loading={busy} disabled={!canGo} icon={<ArrowRightLeft size={18} aria-hidden />} onClick={() => void submit()}>
            {target ? `Migrate to ${target}` : "Migrate"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {block && (
          <p className="flex gap-2 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
            <Shield size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{block}</span>
          </p>
        )}

        <fieldset>
          <legend className="mb-2 text-13 font-medium text-fg-2">Target node</legend>
          <div className="overflow-hidden rounded-control border border-line" role="radiogroup" aria-label="Target node">
            {others.map((n) => {
              const online = isOnline(n);
              const why = p?.notAllowed[n.node];
              const reason = !online
                ? "offline"
                : why?.ha.length
                  ? "kept off by an HA rule"
                  : why?.storages.length
                    ? `no ${why.storages.join(", ")}`
                    : why || (p?.allowed && !p.allowed.includes(n.node))
                      ? "not allowed"
                      : undefined;
              const selected = target === n.node;
              return (
                <button
                  key={n.node}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!online}
                  onClick={() => {
                    if (n.node === target) return;
                    setTarget(n.node);
                    setStorage("");
                  }}
                  className={cx(
                    "pressable flex min-h-touch w-full items-center gap-3 border-b border-line px-3 py-2.5 text-left last:border-b-0 disabled:opacity-45",
                    selected && "bg-accent-soft",
                  )}
                >
                  <StatusDot tone={online ? "ok" : "err"} status={online ? "online" : "offline"} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-15">{n.node}</span>
                    {reason && <span className={cx("block text-xs", online ? "text-warn" : "text-fg-3")}>{reason}</span>}
                  </span>
                  {selected && <Check size={18} className="shrink-0 text-accent" aria-hidden />}
                </button>
              );
            })}
          </div>
        </fieldset>

        <p className="text-13 leading-snug text-fg-2">{mode}</p>

        {g.type === "lxc" && running && (
          <TextField
            label="Shutdown timeout"
            hint="Seconds to wait for a clean shutdown before the move (PVE default 180)."
            value={timeout}
            onChange={setTimeoutS}
            error={timeoutBad ? "1 to 3600 seconds" : undefined}
            trailing={<span className="text-13 text-fg-3">s</span>}
          />
        )}

        <Select
          label="Target storage"
          hint={bytes ? `${formatBytes(bytes)} of local disks are copied.` : "Only matters for disks on local storage."}
          value={chosenStorage}
          onChange={setStorage}
          disabled={!target}
          options={[{ value: "", label: "Same storage names as now" }, ...storageOptions.map((s) => ({ value: s.storage, label: `${s.storage} (${s.plugintype ?? "storage"})` }))]}
        />

        {precheckPending ? (
          <Skeleton className="h-12 w-full rounded-control" />
        ) : (
          (check.blockers.length > 0 || check.notes.length > 0) && (
            <ul className="space-y-2" aria-label="Migration check">
              {check.blockers.map((b) => (
                <li key={b} className="flex gap-2 rounded-control bg-err-soft p-3 text-13 leading-snug text-err">
                  <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
                  <span tabIndex={-1} className="select-text">{b}</span>
                </li>
              ))}
              {check.notes.map((n) => (
                <li key={n} className="flex gap-2 rounded-control bg-surface-2 p-3 text-13 leading-snug text-fg-2">
                  <ArrowRightLeft size={15} className="mt-0.5 shrink-0" aria-hidden />
                  <span>{n}</span>
                </li>
              ))}
            </ul>
          )
        )}
        {g.type === "qemu" && precheck.isError && (
          <p className="text-13 leading-snug text-fg-3">PVE did not answer the migration check; it checks again when the migration starts.</p>
        )}
        {g.hastate && (
          <p className="text-13 leading-snug text-fg-3">
            This guest is HA-managed: PVE hands the move to the HA manager, which migrates it.
          </p>
        )}
      </div>
    </BottomSheet>
  );
}
