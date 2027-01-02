import { CircleCheck, Plus, RotateCcw, ShieldAlert, Trash2, TriangleAlert, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, pve, pvePath, type PveChanges } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { useNow } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import type { NetIface } from "../../lib/node-queries.ts";
import {
  APPLY_LATE_MS,
  APPLY_WAIT_MS,
  BRIDGE_NAME,
  applyNetwork,
  changedIfaces,
  dismissApply,
  followIface,
  freePorts,
  ifacePutBody,
  lockReason,
  lockedEdit,
  managementTouched,
  nextBridgeName,
  portsOf,
  revertNetwork,
  useApplyState,
  type IfaceForm,
  type NetLocks,
} from "../../lib/network.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, Chip, ConfirmSheet, KeyValue, Switch, TextField } from "../ui/index.ts";
import { Notice } from "../guest/shared.tsx";

/** The pending diff, coloured. `inline` renders spans so it can sit inside a paragraph. */
export function DiffView({ diff, label, inline }: { diff: string; label: string; inline?: boolean }) {
  const lines = diff.replace(/\n$/, "").split("\n");
  const Row = inline ? "span" : "div";
  return (
    <Row
      role="region"
      aria-label={label}
      tabIndex={0}
      className="block max-h-80 select-text overflow-auto rounded-card border border-line bg-surface py-2 font-mono text-12 leading-[18px]"
    >
      <Row className="block w-max min-w-full">
        {lines.map((l, i) => (
          <Row
            key={i}
            className={cx(
              "block px-3 whitespace-pre",
              l.startsWith("+++") || l.startsWith("---") || l.startsWith("@@")
                ? "text-fg-3"
                : l.startsWith("+")
                  ? "bg-ok-soft text-ok"
                  : l.startsWith("-")
                    ? "bg-err-soft text-err"
                    : "text-fg-2",
            )}
          >
            {l || " "}
          </Row>
        ))}
      </Row>
    </Row>
  );
}

/** Everything the list of interfaces knows about one, for the desktop drawers: its table has
 *  room for less. */
export function IfaceFacts({ i, className }: { i: NetIface; className?: string }) {
  const fact = (label: string, value: string | number | undefined, mono = true) => value !== undefined && value !== "" && { label, value: String(value), mono, wrap: true };
  return (
    <KeyValue
      className={className}
      items={[
        { label: "State", value: i.active ? "active" : i.exists === 0 ? "inactive, device not present" : "inactive" },
        fact("Address", i.cidr ?? (i.address ? `${i.address}${i.netmask ? `/${i.netmask}` : ""}` : undefined)),
        fact("Gateway", i.gateway),
        fact("IPv6", i.cidr6 ?? i.address6),
        fact("Gateway v6", i.gateway6),
        fact("Ports", i.bridge_ports),
        fact("VLAN IDs", i.bridge_vids),
        fact("Members", i.slaves),
        fact("Bond mode", i.bond_mode),
        fact("Parent", i["vlan-raw-device"]),
        fact("VLAN", i["vlan-id"]),
        fact("MTU", i.mtu),
        fact("Also known as", i.altnames?.join(", ")),
        fact("Comment", i.comments?.trim(), false),
      ]}
    />
  );
}

/** Apply and Revert under the pending diff. */
export function PendingActions({ node, changes, locks }: { node: string; changes: PveChanges; locks: NetLocks | undefined }) {
  const me = useSession();
  const block = mutationBlock(me);
  const [confirm, setConfirm] = useState<"apply" | "revert" | null>(null);
  const unmatched = changedIfaces(changes.diff).has("?");
  const mgmtTouched = managementTouched(changes.diff, locks);
  // One apply at a time, and no revert under one that is running.
  const phase = useApplyState(node)?.phase;
  const running = phase === "sending" || phase === "waiting";
  const url = me?.pve.url ?? "its Proxmox URL";

  return (
    <>
      <div className="mt-3 flex gap-3 desk:justify-end desk:[&>button]:w-auto desk:[&>button]:px-6">
        <Button variant="secondary" full icon={<RotateCcw size={18} />} disabled={!!block || running} onClick={() => setConfirm("revert")}>
          Revert
        </Button>
        <Button variant="primary" full icon={<Upload size={18} />} disabled={!!block || running} onClick={() => setConfirm("apply")}>
          Apply changes
        </Button>
      </div>
      {block && <p className="mt-1.5 px-1 text-xs text-fg-3">{block}</p>}

      <ConfirmSheet
        open={confirm === "apply"}
        onClose={() => setConfirm(null)}
        title="Apply network changes?"
        subject={node}
        subjectDetail={`reachable at ${url}`}
        confirmLabel="Apply changes"
        typeToConfirm={node}
        {...(block ? { blocked: block } : {})}
        message={
          <>
            <span className="block font-semibold text-err">
              A wrong network configuration can cut this host off. PocketPVE and the Proxmox web
              interface reach it at <span tabIndex={-1} className="select-text font-mono [overflow-wrap:anywhere]">{url}</span>; if that stops answering, the
              only way back is a console on the machine itself.
            </span>
            {mgmtTouched.length > 0 && (
              <span className="mt-2 block rounded-control bg-warn-soft p-2 text-warn">
                These changes touch {mgmtTouched.join(", ")}, which the management IP {mgmtTouched.length === 1 ? "depends" : "depend"} on. Check
                them line by line.
              </span>
            )}
            {unmatched && (
              <span className="mt-2 block text-13">
                Some changed lines could not be matched to an interface, so they may affect the management one: read the whole diff.
              </span>
            )}
            <span className="mt-3 block text-13 font-medium text-fg">This will be applied ({"/etc/network/interfaces.new"} replaces the live file):</span>
            <span className="mt-1.5 block">
              <DiffView diff={changes.diff} label="Changes to apply" inline />
            </span>
            {changes.truncated && (
              <span className="mt-1.5 block text-13 font-medium text-warn">
                This diff is cut at 6 KiB: you are not seeing all of it. Read the full diff in the Proxmox web interface before applying.
              </span>
            )}
          </>
        }
        onConfirm={() => {
          void applyNetwork(node, changes.diff);
        }}
      />
      <ConfirmSheet
        open={confirm === "revert"}
        onClose={() => setConfirm(null)}
        title="Revert network changes?"
        subject={node}
        subjectDetail="pending network configuration"
        confirmLabel="Revert changes"
        {...(block ? { blocked: block } : {})}
        message="Discards every pending change (deletes /etc/network/interfaces.new), including ones made in the Proxmox web interface. The live network is not touched."
        onConfirm={() => runTask("Revert network changes", () => revertNetwork(node))}
      />
    </>
  );
}

/** The apply in progress, or how it ended. */
export function ApplyStatus({ node }: { node: string }) {
  const s = useApplyState(node);
  const now = useNow(1000);
  const url = useSession()?.pve.url;
  if (!s) return null;
  const elapsed = Math.max(0, Math.round((now - s.startedAt) / 1000));

  if (s.phase === "sending" || s.phase === "waiting")
    return (
      <Card className="mb-4" aria-live="polite">
        <div className="flex items-center gap-3">
          <span className="size-5 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="text-15 font-semibold">Applying network changes</div>
            <div className="num text-13 text-fg-2">
              {s.phase === "sending" ? "Sending to the host…" : `Waiting for ${node} to answer again · ${elapsed} s of ${APPLY_WAIT_MS / 1000}`}
            </div>
          </div>
        </div>
      </Card>
    );

  if (s.phase === "back")
    return (
      <Card className="mb-4" aria-live="polite">
        <div className="flex items-start gap-3">
          <CircleCheck size={20} className="mt-0.5 shrink-0 text-ok" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="text-15 font-semibold">{node} is back</div>
            <div className="text-13 text-fg-2">
              {s.stillPending
                ? "The host answers, but changes are still pending: the apply may not have run. Check the task log."
                : `The new network configuration is live and the host answered after ${elapsed} s.`}
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={dismissApply}>
            Dismiss
          </Button>
        </div>
      </Card>
    );

  if (s.phase === "error")
    return (
      <Card className="mb-4" aria-live="polite">
        <div className="flex items-start gap-3">
          <TriangleAlert size={20} className="mt-0.5 shrink-0 text-err" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="text-15 font-semibold">Apply failed</div>
            <div tabIndex={-1} className="select-text text-13 text-fg-2 [overflow-wrap:anywhere]">{s.message}</div>
          </div>
          <Button size="sm" variant="ghost" onClick={dismissApply}>
            Dismiss
          </Button>
        </div>
      </Card>
    );

  return (
    <Card className="mb-4" aria-live="assertive">
      <div className="flex items-start gap-3">
        <ShieldAlert size={20} className="mt-0.5 shrink-0 text-err" aria-hidden />
        <div className="min-w-0 flex-1 space-y-2 text-13 text-fg-2">
          <div className="text-15 font-semibold text-fg">{node} has not come back</div>
          <p>
            No answer from <span tabIndex={-1} className="select-text font-mono [overflow-wrap:anywhere]">{url ?? "the host"}</span> for {APPLY_WAIT_MS / 1000} s
            after applying. It may still be reloading, longer if it is reached over Tailscale or a VPN (PocketPVE goes on asking
            until {APPLY_LATE_MS / 60_000} minutes after the apply), or the new configuration cut it off.
          </p>
          <p className="font-medium text-fg">To recover:</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Open a console on the machine itself: a monitor and keyboard, IPMI/iKVM, or someone on site.</li>
            <li>
              Log in as root. If <span tabIndex={-1} className="select-text font-mono">/etc/network/interfaces.new</span> still exists the changes were never
              applied: remove it (<span tabIndex={-1} className="select-text font-mono">rm /etc/network/interfaces.new</span>).
            </li>
            <li>
              Otherwise the change is in <span tabIndex={-1} className="select-text font-mono">/etc/network/interfaces</span>: undo the lines below (lines
              with + were added, - were removed), then run <span tabIndex={-1} className="select-text font-mono">ifreload -a</span>.
            </li>
          </ol>
          <DiffView diff={s.diff} label="The changes that were applied" />
        </div>
      </div>
      <div className="mt-3 flex justify-end">
        <Button size="sm" variant="ghost" onClick={dismissApply}>
          Dismiss
        </Button>
      </div>
    </Card>
  );
}

function PortPicker({ options, value, onChange, disabled }: { options: string[]; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const all = [...new Set([...value, ...options])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return (
    <div>
      <div className="mb-1.5 text-13 font-medium text-fg-2">Bridge ports</div>
      {all.length === 0 ? (
        <p className="text-13 text-fg-3">No free network device. A bridge without ports is an isolated network for guests.</p>
      ) : (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Bridge ports">
          {all.map((p) => (
            <span key={p} className={disabled ? "pointer-events-none opacity-60" : undefined}>
              <Chip selected={value.includes(p)} onClick={() => onChange(value.includes(p) ? value.filter((x) => x !== p) : [...value, p])}>
                <span className="font-mono">{p}</span>
              </Chip>
            </span>
          ))}
        </div>
      )}
      {!disabled && <p className="mt-1.5 text-xs text-fg-3">No ports: guests on it only reach each other. A port connects it to that network.</p>}
    </div>
  );
}

const STAGED = "Saved as a pending change: nothing changes on the host until you apply it.";

/** Proxmox's message with the field errors behind it, less `shown`, which its field names. */
const refusal = (e: ApiError, shown?: string) =>
  [e.message, ...Object.entries(e.errors ?? {}).flatMap(([k, v]) => (k === shown ? [] : [`${k}: ${v}`]))].join(" · ");

/** Edit one interface: comment and autostart; VLAN-aware and ports for a Linux bridge. */
export function IfaceSheet({
  node,
  iface,
  ifaces,
  locks,
  onClose,
}: {
  node: string;
  iface: NetIface | null;
  ifaces: NetIface[];
  locks: NetLocks | undefined;
  onClose: () => void;
}) {
  const me = useSession();
  const block = mutationBlock(me);
  const [form, setForm] = useState<IfaceForm>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const desk = useDesk();

  // A poll hands in a new object while the sheet is open: it must not undo what was typed.
  useEffect(() => setForm((f) => (iface ? followIface(f, iface) : undefined)), [iface]);
  useEffect(() => {
    setError(undefined);
    setBusy(false);
  }, [iface?.iface]);

  if (!iface) return <BottomSheet open={false} onClose={onClose} />;
  const lock = lockReason(iface.iface, locks);
  const hardLocked = !!locks && locks.mgmt.length > 0 && locks.locked.has(iface.iface);
  // No usable lock information: nothing may change (the server would refuse anyway).
  const frozen = !!lock && !hardLocked;
  const bridge = iface.type === "bridge";
  const current = form?.iface === iface.iface ? form : followIface(undefined, iface);
  const { comments, autostart, vlanAware, ports } = current.fields;
  const set = (patch: Partial<IfaceForm["fields"]>) => setForm({ ...current, fields: { ...current.fields, ...patch } });
  const deletable = !hardLocked && !frozen && (bridge || iface.type === "vlan" || iface.type === "bond");

  const save = async () => {
    setBusy(true);
    setError(undefined);
    const edit = hardLocked ? lockedEdit(iface, comments) : { comments, autostart, vlanAware, ports };
    try {
      await runTask(`Stage changes to ${iface.iface}`, () => pve.put(pvePath("nodes", node, "network", iface.iface), ifacePutBody(iface, edit)), { rethrow: true });
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? refusal(e) : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <BottomSheet
        desktopMode="drawer"
        open={!confirmDelete}
        onClose={onClose}
        locked={busy}
        title={<span className="font-mono">{iface.iface}</span>}
        subtitle={`${iface.type ?? "interface"} on ${node}`}
        footer={
          <div className="flex gap-3">
            {deletable && (
              <Button variant="danger-soft" icon={<Trash2 size={18} />} disabled={!!block || busy} onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            )}
            <Button variant="primary" full loading={busy} disabled={!!block || frozen} onClick={() => void save()}>
              Stage change
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {lock && <Notice tone={hardLocked ? "blocked" : "info"}>{lock}</Notice>}
          {block && <Notice tone="blocked">{block}</Notice>}
          {current.conflict && <Notice tone="info">This interface changed on the host while you were editing. What you changed here is kept.</Notice>}
          {desk && <IfaceFacts i={iface} className="-mx-gutter border-y border-line" />}
          <TextField label="Comment" value={comments} onChange={(v) => set({ comments: v })} disabled={frozen} maxLength={200} />
          <Switch
            label="Autostart"
            description="Bring the interface up at boot"
            checked={hardLocked ? !!iface.autostart : autostart}
            onChange={(v) => set({ autostart: v })}
            disabled={hardLocked || frozen}
          />
          {bridge && (
            <>
              <Switch
                label="VLAN aware"
                description="Guests on this bridge can use VLAN tags"
                checked={hardLocked ? iface.bridge_vlan_aware === 1 : vlanAware}
                onChange={(v) => set({ vlanAware: v })}
                disabled={hardLocked || frozen}
              />
              <PortPicker
                options={hardLocked || frozen ? [] : freePorts(ifaces, locks, iface.iface)}
                value={hardLocked ? portsOf(iface) : ports}
                onChange={(v) => set({ ports: v })}
                disabled={hardLocked || frozen}
              />
            </>
          )}
          {error && <p tabIndex={-1} className="select-text rounded-control bg-err-soft p-3 text-13 text-err [overflow-wrap:anywhere]">{error}</p>}
          <p className="text-xs text-fg-3">{STAGED} Addresses and gateways are not edited in PocketPVE.</p>
        </div>
      </BottomSheet>
      <ConfirmSheet
        open={confirmDelete}
        onClose={() => {
          setConfirmDelete(false);
          onClose();
        }}
        title={`Delete ${iface.iface}?`}
        subject={iface.iface}
        subjectDetail={`${iface.type} on ${node}`}
        confirmLabel={`Delete ${iface.iface}`}
        {...(block ? { blocked: block } : {})}
        message={`${STAGED} Guests attached to ${iface.iface} lose their network once it is applied.`}
        onConfirm={() => runTask(`Stage deleting ${iface.iface}`, () => pve.del(pvePath("nodes", node, "network", iface.iface)))}
      />
    </>
  );
}

/** A new Linux bridge with no address: ports optional (none makes an isolated guest network). */
export function NewBridgeSheet({ node, open, onClose, ifaces, locks }: { node: string; open: boolean; onClose: () => void; ifaces: NetIface[]; locks: NetLocks | undefined }) {
  const me = useSession();
  const block = mutationBlock(me);
  const [name, setName] = useState("");
  const [vlanAware, setVlanAware] = useState(false);
  const [autostart, setAutostart] = useState(true);
  const [ports, setPorts] = useState<string[]>([]);
  const [comments, setComments] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setName(nextBridgeName(ifaces));
    setVlanAware(false);
    setAutostart(true);
    setPorts([]);
    setComments("");
    setErrors({});
    setError(undefined);
    setBusy(false);
    // Only on open: a poll must not reset what the user typed.
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const taken = ifaces.some((i) => i.iface === name);
  const nameError = !BRIDGE_NAME.test(name) ? "vmbr followed by a number, e.g. vmbr1" : taken ? `${name} already exists` : errors.iface;
  const lock = locks?.mgmt.length ? undefined : lockReason("", locks);

  const create = async () => {
    if (nameError) return;
    setBusy(true);
    setErrors({});
    setError(undefined);
    try {
      await runTask(
        `Stage new bridge ${name}`,
        () =>
          pve.post(pvePath("nodes", node, "network"), {
            iface: name,
            type: "bridge",
            autostart,
            ...(vlanAware ? { bridge_vlan_aware: true } : {}),
            ...(ports.length ? { bridge_ports: ports.join(" ") } : {}),
            ...(comments.trim() ? { comments: comments.trim() } : {}),
          }),
        { rethrow: true },
      );
      onClose();
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.errors ?? {});
        setError(refusal(e, "iface"));
      } else setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      desktopMode="drawer"
      open={open}
      onClose={onClose}
      locked={busy}
      title="New bridge"
      subtitle={`Linux bridge on ${node}, no IP address`}
      footer={
        <Button variant="primary" full icon={<Plus size={18} />} loading={busy} disabled={!!block || !!lock || !!nameError} onClick={() => void create()}>
          Stage {BRIDGE_NAME.test(name) ? name : "bridge"}
        </Button>
      }
    >
      <div className="space-y-4">
        {lock && <Notice tone="info">{lock}</Notice>}
        {block && <Notice tone="blocked">{block}</Notice>}
        <TextField
          label="Name"
          value={name}
          onChange={(v) => {
            setName(v.trim());
            // The server's refusal was about the old name.
            setErrors({});
            setError(undefined);
          }}
          mono
          error={name ? nameError : undefined}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <Switch label="Allow VLAN tags on this bridge" checked={vlanAware} onChange={setVlanAware} />
        <Switch label="Start at boot" checked={autostart} onChange={setAutostart} />
        <PortPicker options={freePorts(ifaces, locks)} value={ports} onChange={setPorts} />
        <TextField label="Comment" value={comments} onChange={setComments} maxLength={200} placeholder="isolated lab network" />
        {error && <p tabIndex={-1} className="select-text rounded-control bg-err-soft p-3 text-13 text-err [overflow-wrap:anywhere]">{error}</p>}
        <p className="text-xs text-fg-3">{STAGED}</p>
      </div>
    </BottomSheet>
  );
}
