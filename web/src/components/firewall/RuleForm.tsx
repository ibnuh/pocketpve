/** Add or edit one guest firewall rule in a bottom sheet. Validation and the request
 *  bodies live in lib/firewall-edit.ts; PVE's own field errors are shown per field. */
import { Check } from "lucide-react";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import {
  LOG_LEVELS,
  PORT_PROTOCOLS,
  PROTOCOLS,
  RULE_ACTIONS,
  ruleCreateBody,
  ruleToForm,
  ruleUpdateBody,
  validateRuleForm,
  isIcmp,
} from "../../lib/firewall-edit.ts";
import type { RuleAction, RuleDirection, RuleForm, RuleFormErrors, RuleMatchMode } from "../../lib/firewall-edit.ts";
import type { FirewallRule } from "../../lib/firewall.ts";
import { createGuestRule, updateGuestRule, useFirewallMacros, useFirewallRefs } from "../../lib/firewall-queries.ts";
import type { FirewallRef, FirewallScope } from "../../lib/firewall-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import { BottomSheet, Button, Chip, Meta, SearchInput, Segmented, Select, Switch, TextField, SheetFooter } from "../ui/index.ts";
import { Notice } from "../guest/shared.tsx";

/** PVE's parameter names -> form fields, for `ApiError.errors`. */
const FIELD_OF: Record<string, keyof RuleForm> = {
  macro: "macro",
  proto: "proto",
  dport: "dport",
  sport: "sport",
  "icmp-type": "icmpType",
  source: "source",
  dest: "dest",
  iface: "iface",
  log: "log",
  comment: "comment",
};

function MacroPicker({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  const macros = useFirewallMacros();
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const all = [...(macros.data ?? [])].sort((a, b) => a.macro.localeCompare(b.macro));
    const t = q.trim().toLowerCase();
    return t ? all.filter((m) => m.macro.toLowerCase().includes(t) || m.descr?.toLowerCase().includes(t)) : all;
  }, [macros.data, q]);
  const picked = macros.data?.find((m) => m.macro === value);
  return (
    <div className="space-y-2">
      <div className="text-13 font-medium text-fg-2">Macro</div>
      {value && (
        <div className="flex min-w-0 items-baseline gap-2 rounded-control bg-accent-soft px-3 py-2">
          <span className="font-mono text-15 font-semibold">{value}</span>
          {picked?.descr && <span className="truncate text-13 text-fg-2">{picked.descr}</span>}
        </div>
      )}
      <SearchInput value={q} onChange={setQ} placeholder="Search macros (SSH, HTTP, DNS…)" label="Search macros" />
      <div className="max-h-56 overflow-y-auto [scrollbar-gutter:stable] [scrollbar-width:thin] rounded-control border border-line" role="listbox" aria-label="Macros">
        {macros.isError ? (
          <p className="p-3 text-13 text-err">Could not read the macro list.</p>
        ) : !macros.data ? (
          <p className="p-3 text-13 text-fg-2">Loading macros…</p>
        ) : list.length === 0 ? (
          <p className="p-3 text-13 text-fg-2">No macro matches.</p>
        ) : (
          list.map((m) => (
            <button
              key={m.macro}
              type="button"
              role="option"
              aria-selected={m.macro === value}
              onClick={() => onChange(m.macro)}
              className={cx(
                "pressable flex min-h-touch w-full items-center gap-2 border-b border-line px-3 py-1.5 text-left last:border-b-0",
                m.macro === value && "bg-surface-2",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="block font-mono text-14">{m.macro}</span>
                {m.descr && <span className="block truncate text-13 text-fg-2">{m.descr}</span>}
              </span>
              {m.macro === value && <Check size={16} className="shrink-0 text-accent" aria-hidden />}
            </button>
          ))
        )}
      </div>
      {error && <p className="text-13 text-err">{error}</p>}
    </div>
  );
}

/** Source / destination with one-tap aliases and IP sets of this guest and the datacenter. */
function AddressField({
  label,
  value,
  onChange,
  error,
  refs,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  refs: FirewallRef[];
}) {
  return (
    <div className="space-y-2">
      <TextField
        label={label}
        value={value}
        onChange={onChange}
        error={error}
        mono
        placeholder="any"
        hint="IP, CIDR, range or alias, comma separated; or one +ipset"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      {refs.length > 0 && (
        <div className="-mx-1 -mt-1 flex gap-2 overflow-x-auto px-1 py-1 desk:flex-wrap">
          {refs.map((r) => (
            <Chip key={`${r.scope}-${r.type}-${r.name}`} selected={value === r.ref} onClick={() => onChange(value === r.ref ? "" : r.ref)} className="font-mono">
              {r.ref}
              {r.scope === "dc" && <span className="text-2xs opacity-70">dc</span>}
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}

export interface RuleFormSheetProps {
  open: boolean;
  onClose: () => void;
  g: GuestRef;
  scope: FirewallScope;
  subtitle: ReactNode;
  /** The rule being edited; undefined adds a new rule at the top. */
  rule?: FirewallRule | undefined;
  /** Digest of the rule list, for a new rule. */
  digest?: string | undefined;
  /** The guest's netN keys, undefined until its config is loaded. */
  nics: string[] | undefined;
  block: string | undefined;
}

export function RuleFormSheet({ open, onClose, g, scope, subtitle, rule, digest, nics, block }: RuleFormSheetProps) {
  const [f, setF] = useState<RuleForm>(() => ruleToForm(rule));
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverErrors, setServerErrors] = useState<RuleFormErrors>({});
  const [message, setMessage] = useState<string | undefined>();
  const macros = useFirewallMacros(open);
  const refs = useFirewallRefs(scope, open);
  useOnOpen(open, () => {
    setF(ruleToForm(rule));
    setTried(false);
    setBusy(false);
    setServerErrors({});
    setMessage(undefined);
  });

  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => {
    setF((p) => ({ ...p, [k]: v }));
    setServerErrors((e) => {
      if (!(k in e)) return e;
      const next = { ...e };
      delete next[k];
      return next;
    });
  };

  const errors = validateRuleForm(f, { macros: macros.data?.map((m) => m.macro), nics, original: rule });
  // Show an error once the user tried to save, or as soon as the field has content.
  const shown = (k: keyof RuleForm): string | undefined => {
    const e = serverErrors[k] ?? errors[k];
    if (!e) return undefined;
    const v = f[k];
    return tried || (typeof v === "string" && v.trim() !== "") || serverErrors[k] ? e : undefined;
  };

  const editing = !!rule;
  const ported = PORT_PROTOCOLS.includes(f.proto);
  const icmp = isIcmp(f.proto);
  const body = editing ? ruleUpdateBody(f, rule) : undefined;
  const unchanged = editing && !body;

  const submit = async () => {
    setTried(true);
    setMessage(undefined);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      if (editing) {
        if (body) await updateGuestRule(g, `Edit rule #${rule.pos} of ${subtitle}`, rule.pos, body);
      } else {
        await createGuestRule(g, `Add rule to ${subtitle}`, ruleCreateBody(f, digest));
      }
      onClose();
    } catch (e) {
      const fieldErrors: RuleFormErrors = {};
      if (e instanceof ApiError && e.errors) {
        for (const [k, v] of Object.entries(e.errors)) {
          const field = FIELD_OF[k];
          if (field) fieldErrors[field] = String(v).trim();
        }
      }
      setServerErrors(fieldErrors);
      // Every reason, also of controls and hidden fields that show no error of their own.
      setMessage(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const protoOptions = PROTOCOLS.map((p) => ({ value: p, label: p === "" ? "Any protocol" : p }));
  if (f.proto && !(PROTOCOLS as readonly string[]).includes(f.proto)) protoOptions.push({ value: f.proto as (typeof PROTOCOLS)[number], label: f.proto });
  const ifaceOptions = [{ value: "", label: "Any interface" }, ...(nics ?? []).map((n) => ({ value: n, label: n }))];
  if (f.iface && !(nics ?? []).includes(f.iface)) ifaceOptions.push({ value: f.iface, label: nics ? `${f.iface} (not on this guest)` : f.iface });

  return (
    <BottomSheet
      desktopMode="drawer"
      open={open}
      onClose={onClose}
      locked={busy}
      title={editing ? `Edit rule #${rule.pos}` : "Add rule"}
      subtitle={editing ? subtitle : <Meta items={[subtitle, "goes to the top"]} />}
      footer={
        <SheetFooter onClose={onClose} busy={busy}>
          <Button variant="primary" full loading={busy} disabled={!!block || unchanged} onClick={() => void submit()}>
            {editing ? "Save rule" : "Add rule"}
          </Button>
        </SheetFooter>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        {message && <Notice tone="warn" copyable>{message}</Notice>}
        <div className="space-y-4 desk:grid desk:grid-cols-2 desk:items-start desk:gap-3 desk:space-y-0">
          <div className="space-y-2">
            <div className="text-13 font-medium text-fg-2">Direction</div>
            <Segmented<RuleDirection>
              className="w-full"
              label="Direction"
              items={[
                { value: "in", label: "Incoming" },
                { value: "out", label: "Outgoing" },
              ]}
              value={f.type}
              onChange={(v) => set("type", v)}
            />
          </div>
          <div className="space-y-2">
            <div className="text-13 font-medium text-fg-2">Action</div>
            <Segmented<RuleAction> className="w-full" label="Action" items={RULE_ACTIONS.map((a) => ({ value: a, label: a }))} value={f.action} onChange={(v) => set("action", v)} />
          </div>
        </div>
        <div className="space-y-2">
          <div className="text-13 font-medium text-fg-2">Match</div>
          <Segmented<RuleMatchMode>
            className="w-full"
            label="Match by"
            items={[
              { value: "macro", label: "Macro" },
              { value: "proto", label: "Protocol" },
            ]}
            value={f.mode}
            onChange={(v) => set("mode", v)}
          />
        </div>
        {f.mode === "macro" ? (
          <MacroPicker value={f.macro} onChange={(v) => set("macro", v)} error={shown("macro")} />
        ) : (
          <>
            <Select label="Protocol" value={f.proto as (typeof PROTOCOLS)[number]} onChange={(v) => set("proto", v)} options={protoOptions} error={shown("proto")} />
            {ported && (
              <div className="grid grid-cols-2 gap-3">
                <TextField
                  label="Dest. port"
                  value={f.dport}
                  onChange={(v) => set("dport", v)}
                  error={shown("dport")}
                  mono
                  placeholder="any"
                  inputMode="text"
                  autoCapitalize="off"
                  spellCheck={false}
                />
                <TextField
                  label="Source port"
                  value={f.sport}
                  onChange={(v) => set("sport", v)}
                  error={shown("sport")}
                  mono
                  placeholder="any"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </div>
            )}
            {ported && <p className="-mt-2 text-13 text-fg-3">22, 80,443, 8000:8100 or a service name</p>}
            {icmp && (
              <TextField
                label="ICMP type"
                value={f.icmpType}
                onChange={(v) => set("icmpType", v)}
                error={shown("icmpType")}
                mono
                placeholder="any (e.g. echo-request)"
                autoCapitalize="off"
                spellCheck={false}
              />
            )}
          </>
        )}
        <div className="space-y-4 desk:grid desk:grid-cols-2 desk:items-start desk:gap-3 desk:space-y-0">
          <AddressField label="Source" value={f.source} onChange={(v) => set("source", v)} error={shown("source")} refs={refs.data ?? []} />
          <AddressField label="Destination" value={f.dest} onChange={(v) => set("dest", v)} error={shown("dest")} refs={refs.data ?? []} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Select label="Interface" value={f.iface} onChange={(v) => set("iface", v)} options={ifaceOptions} error={shown("iface")} />
          <Select
            label="Log level"
            value={f.log}
            onChange={(v) => set("log", v)}
            options={LOG_LEVELS.map((l) => ({ value: l, label: l === "nolog" ? "No logging" : l }))}
            error={shown("log")}
          />
        </div>
        <TextField label="Comment" value={f.comment} onChange={(v) => set("comment", v)} error={shown("comment")} placeholder="Optional" />
        <Switch label="Enabled" checked={f.enable} onChange={(v) => set("enable", v)} />
      </div>
    </BottomSheet>
  );
}
