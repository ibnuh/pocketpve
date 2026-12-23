/** Edit, add or remove one network interface of a guest. Loaded on first use. */
import { useMemo, useState } from "react";
import { errorMessage, pve } from "../../lib/api.ts";
import { guestApi } from "../../lib/guest-queries.ts";
import type { GuestConfig, GuestRef, PendingEntry } from "../../lib/guest-queries.ts";
import { GUEST_KIND, isRunning } from "../../lib/guests.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import { useNetwork } from "../../lib/node-queries.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { queryClient } from "../../lib/queries.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, ConfirmSheet, Select, Switch, TextField } from "../ui/index.ts";
import { bridgesOf } from "./create.ts";
import {
  NIC_MODELS,
  STALE_CONFIG,
  applyIpconfig,
  applyNet,
  formFromNet,
  freeName,
  freeNetIndex,
  gatewayWarning,
  hasCloudInit,
  isStaleConfig,
  macOf,
  newNet,
  newNicForm,
  nicChanges,
  nicErrors,
  usedNames,
} from "./netconfig.ts";
import type { FieldChange, IpMode, NicForm } from "./netconfig.ts";
import { pendingChanges } from "./parse.ts";
import { Notice } from "./shared.tsx";

export interface NetworkSheetProps {
  open: boolean;
  onClose: () => void;
  g: GuestResource;
  gref: GuestRef;
  cfg: GuestConfig;
  /** "net0", or undefined to add one. */
  netKey: string | undefined;
  /** Keys with a pending change: a new interface does not reuse their numbers. */
  pendingKeys: string[];
  name: string;
  subtitle: string;
  block: string | undefined;
}

/** What the sheet edits, read once when it opens: the digest belongs to these values. */
interface Start {
  cfg: GuestConfig;
  key: string;
  isNew: boolean;
  raw: string;
  ipKey: string;
  ipRaw: string;
  cloudInit: boolean;
  form: NicForm;
}

function start(g: GuestResource, cfg: GuestConfig, netKey: string | undefined, pendingKeys: string[]): Start {
  const key = netKey ?? `net${freeNetIndex([...Object.keys(cfg), ...pendingKeys])}`;
  const isNew = netKey === undefined;
  const raw = isNew ? "" : String(cfg[key] ?? "");
  const cloudInit = g.type === "qemu" && hasCloudInit(cfg);
  const ipKey = key.replace("net", "ipconfig");
  const ipRaw = cloudInit && !isNew ? String(cfg[ipKey] ?? "") : "";
  const bridge = typeof cfg.net0 === "string" ? (formFromNet(g.type, cfg.net0).bridge || "vmbr0") : "vmbr0";
  const form = isNew ? newNicForm(g.type, bridge, g.type === "lxc" ? freeName(cfg) : "", cloudInit) : formFromNet(g.type, raw, ipRaw);
  return { cfg, key, isNew, raw, ipKey, ipRaw, cloudInit, form };
}

/** PUT the guest's config; a stale digest gets a sentence a person can act on. */
async function writeConfig(gref: GuestRef, label: string, body: Record<string, string>): Promise<string | undefined> {
  try {
    await pve.put(guestApi(gref, "config"), body);
  } catch (e) {
    const text = errorMessage(e);
    return isStaleConfig(text) ? STALE_CONFIG : text;
  } finally {
    void queryClient.invalidateQueries({ queryKey: ["pve"] });
  }
  toast(label, { tone: "ok" });
  return undefined;
}

async function noteIfPending(gref: GuestRef, key: string): Promise<void> {
  try {
    const pending = pendingChanges(await pve.get<PendingEntry[]>(guestApi(gref, "pending")));
    if (pending.some((p) => p.key === key)) toast(`${key} changes after a restart`, { tone: "info", detail: "Proxmox lists it as pending on the Config tab." });
  } catch {
    // the Config tab shows pending changes anyway
  }
}

const IP4_MODES: { value: IpMode; label: string }[] = [
  { value: "dhcp", label: "DHCP" },
  { value: "static", label: "Static" },
  { value: "none", label: "None" },
];
const IP6_MODES: { value: IpMode; label: string }[] = [
  { value: "dhcp", label: "DHCP" },
  { value: "auto", label: "SLAAC" },
  { value: "static", label: "Static" },
  { value: "none", label: "None" },
];
const withCurrent = (modes: { value: IpMode; label: string }[], current: IpMode) =>
  modes.some((m) => m.value === current) ? modes : [...modes, { value: current, label: current === "manual" ? "Manual" : current.toUpperCase() }];

export default function NetworkSheet({ open, onClose, g, gref, cfg, netKey, pendingKeys, name, subtitle, block }: NetworkSheetProps) {
  const [s, setS] = useState(() => start(g, cfg, netKey, pendingKeys));
  const [form, setForm] = useState(s.form);
  const [step, setStep] = useState<"form" | "review" | "remove">("form");
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  useOnOpen(open, () => {
    const next = start(g, cfg, netKey, pendingKeys);
    setS(next);
    setForm(next.form);
    setStep("form");
    setShowErrors(false);
    setBusy(false);
    setMessage(undefined);
  });
  const net = useNetwork(gref.node);
  const bridges = useMemo(() => bridgesOf(net.data), [net.data]);

  const type = g.type;
  const kind = GUEST_KIND[type].long.toLowerCase();
  const running = isRunning(g);
  const withIp = type === "lxc" || s.cloudInit;
  const names = type === "lxc" ? usedNames(s.cfg, s.key) : undefined;
  const errors = nicErrors(type, form, { ip: withIp, isNew: s.isNew, ...(names ? { names } : {}) });
  const set = (patch: Partial<NicForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    setMessage(undefined);
  };
  const err = (key: keyof typeof errors) => (showErrors || String(form[key]).trim() ? errors[key] : undefined);

  const nextRaw = s.isNew ? newNet(type, form) : applyNet(type, s.raw, s.form, form);
  const nextIp = s.cloudInit ? applyIpconfig(s.ipRaw, s.form, form) : s.ipRaw;
  const changes: FieldChange[] = s.isNew
    ? nicChanges({ ...s.form, bridge: "", model: "", firewall: false, ip4: "none", ip6: "none" }, form, withIp)
    : nicChanges(s.form, form, withIp);
  const dirty = s.isNew || nextRaw !== s.raw || nextIp !== s.ipRaw;
  const mac = s.isNew ? undefined : macOf(type, s.raw);
  const digest = typeof s.cfg.digest === "string" ? s.cfg.digest : "";

  const save = async () => {
    setBusy(true);
    setMessage(undefined);
    const body: Record<string, string> = {};
    if (nextRaw !== s.raw) body[s.key] = nextRaw;
    if (nextIp !== s.ipRaw) {
      if (nextIp) body[s.ipKey] = nextIp;
      else body.delete = s.ipKey;
    }
    if (digest) body.digest = digest;
    const failed = await writeConfig(gref, `${name}: ${s.key} ${s.isNew ? "added" : "saved"}`, body);
    setBusy(false);
    if (failed) return setMessage(failed);
    onClose();
    void noteIfPending(gref, s.key);
  };

  const remove = async () => {
    // A cloud-init address left behind would be picked up by the next interface with this number.
    const keys = s.cfg[s.ipKey] === undefined || type === "lxc" ? s.key : `${s.key},${s.ipKey}`;
    const failed = await writeConfig(gref, `${name}: ${s.key} removed`, { delete: keys, ...(digest ? { digest } : {}) });
    if (failed) toast(`Removing ${s.key} failed`, { tone: "error", detail: failed });
    else void noteIfPending(gref, s.key);
  };

  const review = () => {
    setShowErrors(true);
    if (Object.keys(errors).length === 0) setStep("review");
    else requestAnimationFrame(() => document.querySelector('[role="dialog"] [aria-invalid="true"]')?.scrollIntoView({ block: "center" }));
  };

  const ipFields = (family: 4 | 6) => {
    const mode = form[`ip${family}`];
    const address = form[`address${family}`];
    const gateway = form[`gateway${family}`];
    const warning = mode === "static" ? gatewayWarning(address, gateway, family) : undefined;
    return (
      <div className="space-y-3">
        <Select
          label={`IPv${family}`}
          value={mode}
          onChange={(v) => set(family === 4 ? { ip4: v } : { ip6: v })}
          options={withCurrent(family === 4 ? IP4_MODES : IP6_MODES.filter((m) => s.cloudInit || type === "lxc" || m.value !== "none"), s.form[`ip${family}`])}
          disabled={!!block}
        />
        {mode === "static" && (
          <>
            <TextField
              label={`IPv${family} address and prefix`}
              value={address}
              onChange={(v) => set(family === 4 ? { address4: v } : { address6: v })}
              error={err(`address${family}`)}
              placeholder={family === 4 ? "192.168.1.20/24" : "2001:db8::20/64"}
              mono
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              disabled={!!block}
            />
            <TextField
              label={`IPv${family} gateway`}
              value={gateway}
              onChange={(v) => set(family === 4 ? { gateway4: v } : { gateway6: v })}
              error={err(`gateway${family}`)}
              hint="Optional."
              mono
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              disabled={!!block}
            />
            {warning && <Notice tone="warn">{warning}</Notice>}
          </>
        )}
      </div>
    );
  };

  const bridgeOptions = [...bridges, ...(s.form.bridge && !bridges.includes(s.form.bridge) ? [s.form.bridge] : [])];
  const reviewing = step === "review";

  return (
    <>
      <BottomSheet
        open={open && step !== "remove"}
        onClose={onClose}
        locked={busy}
        title={reviewing ? `Save ${s.key}?` : s.isNew ? `Add ${s.key}` : `Edit ${s.key}`}
        subtitle={subtitle}
        footer={
          <div className="flex gap-3">
            <Button full onClick={reviewing ? () => setStep("form") : onClose} disabled={busy}>
              {reviewing ? "Back" : "Cancel"}
            </Button>
            {reviewing ? (
              <Button variant="primary" full loading={busy} disabled={!!block} onClick={() => void save()}>
                {s.isNew ? "Add" : "Save"}
              </Button>
            ) : (
              <Button variant="primary" full disabled={!!block || !dirty} onClick={review}>
                {dirty ? "Review" : "No changes"}
              </Button>
            )}
          </div>
        }
      >
        {reviewing ? (
          <div className="space-y-4">
            <dl className="divide-y divide-line rounded-control bg-surface-2 px-3">
              {changes.map((c) => (
                <div key={c.label} className="py-2.5 text-13">
                  <dt className="text-fg-2">{c.label}</dt>
                  <dd className="num mt-0.5 break-all">
                    {!s.isNew && (
                      <>
                        <span className="text-fg-2 line-through decoration-fg-3">{c.from}</span>
                        <span aria-label="becomes"> {"→"} </span>
                      </>
                    )}
                    <span className="font-medium">{c.to}</span>
                  </dd>
                </div>
              ))}
            </dl>
            {running && <Notice tone="warn">The running {kind} may lose its connection at once.</Notice>}
            <Notice tone="warn">If this is the guest you reach PocketPVE through, this change can cut you off.</Notice>
            {message && (
              <Notice tone="warn" copyable>
                {message}
              </Notice>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {block && <Notice tone="blocked">{block}</Notice>}
            {type === "lxc" && s.isNew && (
              <TextField label="Name in the container" value={form.name} onChange={(v) => set({ name: v })} error={err("name")} mono autoCapitalize="off" autoComplete="off" disabled={!!block} />
            )}
            {bridges.length > 0 || net.isLoading ? (
              <Select
                label="Bridge"
                value={form.bridge}
                onChange={(v) => set({ bridge: v })}
                options={bridgeOptions.map((b) => ({ value: b, label: bridges.includes(b) || net.isLoading ? b : `${b} (not listed by the node)` }))}
                disabled={!!block}
              />
            ) : (
              <TextField
                label="Bridge"
                value={form.bridge}
                onChange={(v) => set({ bridge: v })}
                error={err("bridge")}
                hint="The node's bridges cannot be listed: type the name."
                mono
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                disabled={!!block}
              />
            )}
            <TextField label="VLAN tag" value={form.vlan} onChange={(v) => set({ vlan: v })} error={err("vlan")} hint="1 to 4094. Empty for none." inputMode="numeric" autoComplete="off" disabled={!!block} />
            {type === "qemu" && (
              <Select
                label="Model"
                value={form.model}
                onChange={(v) => set({ model: v })}
                options={NIC_MODELS.some((m) => m.value === form.model) ? NIC_MODELS : [...NIC_MODELS, { value: form.model, label: form.model || "unknown" }]}
                disabled={!!block}
              />
            )}
            <div>
              <Switch label="Firewall" description="Apply the guest's firewall rules to this interface." checked={form.firewall} onChange={(v) => set({ firewall: v })} disabled={!!block} />
              {type === "qemu" && <Switch label="Link up" description="Off is like pulling the cable." checked={!form.linkDown} onChange={(v) => set({ linkDown: !v })} disabled={!!block} />}
            </div>
            {s.form.mtu && <TextField label="MTU" value={form.mtu} onChange={(v) => set({ mtu: v })} error={err("mtu")} hint="Empty for the default." inputMode="numeric" disabled={!!block} />}
            {withIp && (
              <>
                {s.cloudInit && <Notice>These addresses are set by cloud-init and apply at the next start of the VM.</Notice>}
                {ipFields(4)}
                {ipFields(6)}
              </>
            )}
            {mac && (
              <p className="text-13 text-fg-3">
                MAC address <span tabIndex={-1} className="select-text font-mono">{mac}</span> is kept.
              </p>
            )}
            {!s.isNew && (
              <Button variant="danger-soft" full disabled={!!block} onClick={() => setStep("remove")}>
                Remove {s.key}
              </Button>
            )}
          </div>
        )}
      </BottomSheet>
      <ConfirmSheet
        open={open && step === "remove"}
        onClose={onClose}
        onConfirm={remove}
        title={`Remove ${s.key}?`}
        subject={name}
        subjectDetail={[s.key, s.form.name, s.form.bridge, mac].filter(Boolean).join(" · ")}
        message={`${running ? `The running ${kind} loses this connection at once. ` : ""}If you reach PocketPVE through it, you are cut off.`}
        confirmLabel={`Remove ${s.key}`}
        blocked={block}
      />
    </>
  );
}
