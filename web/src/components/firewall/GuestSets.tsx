/** A guest's own aliases and IP sets: list, create, delete, and IP set entries. */
import { Plus, Tags, Trash2, X } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { isFirewallName, isIpOrCidr } from "../../lib/firewall-edit.ts";
import { flagOn } from "../../lib/firewall.ts";
import type { FirewallAlias, FirewallIpset } from "../../lib/firewall.ts";
import {
  addIpsetEntry,
  createGuestAlias,
  createGuestIpset,
  deleteGuestAlias,
  deleteGuestIpset,
  removeIpsetEntry,
  useIpsetEntries,
} from "../../lib/firewall-queries.ts";
import type { FirewallScope } from "../../lib/firewall-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import { useLast, useOnOpen } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import { BottomSheet, Button, Card, ConfirmSheet, DataTable, EmptyState, IconButton, ListRow, Meta, Section, SheetFooter, Skeleton, TextField } from "../ui/index.ts";
import { Notice, SectionButton } from "../guest/shared.tsx";
import { Expandable } from "./parts.tsx";

const NAME_HINT = "Starts with a letter; letters, digits, - and _";

/** Alias values and IP set entries: one address or CIDR. */
function cidrError(v: string): string | undefined {
  const t = v.trim();
  if (!t) return "Enter an IP address or CIDR";
  return isIpOrCidr(t) ? undefined : "Not an IP address or CIDR (e.g. 10.20.0.20 or 10.0.0.0/8)";
}

/** Generic two/three field create sheet. */
function CreateSheet({
  open,
  onClose,
  title,
  subtitle,
  block,
  fields,
  onSubmit,
  submitLabel,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle: ReactNode;
  block: string | undefined;
  fields: { key: string; label: string; placeholder?: string; mono?: boolean; hint?: string; validate?: (v: string) => string | undefined }[];
  onSubmit: (values: Record<string, string>) => Promise<unknown>;
  submitLabel: string;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | undefined>();
  useOnOpen(open, () => {
    setValues({});
    setTried(false);
    setBusy(false);
    setServer({});
    setMessage(undefined);
  });
  const errors: Record<string, string | undefined> = {};
  for (const f of fields) errors[f.key] = server[f.key] ?? f.validate?.(values[f.key] ?? "");
  const valid = fields.every((f) => !(f.validate?.(values[f.key] ?? "")));

  const submit = async () => {
    setTried(true);
    setMessage(undefined);
    if (!valid) return;
    setBusy(true);
    try {
      await onSubmit(Object.fromEntries(fields.map((f) => [f.key, (values[f.key] ?? "").trim()])));
      onClose();
    } catch (e) {
      const errs = e instanceof ApiError && e.errors ? Object.fromEntries(Object.entries(e.errors).map(([k, v]) => [k, String(v).trim()])) : {};
      setServer(errs);
      setMessage(Object.keys(errs).some((k) => fields.some((f) => f.key === k)) ? undefined : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title={title}
      subtitle={subtitle}
      footer={
        <SheetFooter onClose={onClose} busy={busy}>
          <Button variant="primary" full loading={busy} disabled={!!block} onClick={() => void submit()}>
            {submitLabel}
          </Button>
        </SheetFooter>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        {message && <Notice tone="warn" copyable>{message}</Notice>}
        {fields.map((f, i) => {
          const v = values[f.key] ?? "";
          return (
            <TextField
              key={f.key}
              label={f.label}
              value={v}
              onChange={(x) => {
                setValues((p) => ({ ...p, [f.key]: x }));
                setServer((p) => {
                  const n = { ...p };
                  delete n[f.key];
                  return n;
                });
              }}
              error={tried || v.trim() || server[f.key] ? errors[f.key] : undefined}
              placeholder={f.placeholder}
              hint={f.hint}
              mono={f.mono}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus={i === 0}
              onEnter={() => void submit()}
            />
          );
        })}
      </div>
    </BottomSheet>
  );
}

const nameField = (label: string, taken: string[]) => ({
  key: "name",
  label,
  mono: true,
  hint: NAME_HINT,
  validate: (v: string) => {
    const t = v.trim();
    if (!t) return "Enter a name";
    if (!isFirewallName(t)) return NAME_HINT;
    if (taken.some((x) => x.toLowerCase() === t.toLowerCase())) return `${t} already exists`;
    return undefined;
  },
});
const commentField = { key: "comment", label: "Comment", placeholder: "Optional" };

function SetEntries({
  scope,
  set,
  block,
  onAdd,
  onRemove,
  onDelete,
}: {
  scope: FirewallScope;
  set: FirewallIpset;
  block: string | undefined;
  onAdd: () => void;
  onRemove: (cidr: string) => void;
  onDelete: () => void;
}) {
  const q = useIpsetEntries(scope, set.name, true);
  return (
    <div className="space-y-2">
      {!q.data ? (
        q.isError ? (
          <p className="text-13 text-err">Could not read this IP set.</p>
        ) : (
          <Skeleton className="h-6 w-40" />
        )
      ) : q.data.length === 0 ? (
        <p className="text-13 text-fg-2">Empty.</p>
      ) : (
        <ul className="divide-y divide-line rounded-control bg-surface-2">
          {q.data.map((e) => {
            const nomatch = flagOn(e.nomatch);
            return (
              <li key={e.cidr} className="flex min-h-touch min-w-0 items-center gap-2 pl-3">
                <span className="min-w-0 flex-1 py-1.5">
                  <span tabIndex={-1} className={cx("block select-text font-mono text-14", nomatch && "line-through")}>{e.cidr}</span>
                  {(nomatch || e.comment) && (
                    <span tabIndex={-1} className="block select-text truncate text-13 text-fg-2"><Meta items={[nomatch && "excluded", e.comment]} /></span>
                  )}
                </span>
                <IconButton label={`Remove ${e.cidr}`} icon={<X size={18} aria-hidden />} disabled={!!block} onClick={() => onRemove(e.cidr)} />
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" icon={<Plus size={16} aria-hidden />} disabled={!!block} onClick={onAdd}>
          Add address
        </Button>
        <Button size="sm" variant="danger-soft" icon={<Trash2 size={16} aria-hidden />} disabled={!!block} onClick={onDelete}>
          Delete set
        </Button>
      </div>
    </div>
  );
}

type Pending =
  | { kind: "alias"; alias: FirewallAlias }
  | { kind: "set"; set: string; entries: boolean }
  | { kind: "entry"; set: string; cidr: string };

export function GuestSets({
  g,
  scope,
  subtitle,
  who,
  aliases,
  ipsets,
  block,
}: {
  g: GuestRef;
  scope: FirewallScope;
  /** "web-01" */
  subtitle: ReactNode;
  /** "CT 9000 on proxmox" */
  who: string;
  aliases: FirewallAlias[] | undefined;
  ipsets: FirewallIpset[] | undefined;
  block: string | undefined;
}) {
  const [sheet, setSheet] = useState<{ kind: "alias" } | { kind: "set" } | { kind: "entry"; set: string } | undefined>();
  const [pending, setPending] = useState<Pending | undefined>();
  const aliasNames = (aliases ?? []).map((a) => a.name);
  const setNames = (ipsets ?? []).map((s) => s.name);
  const desk = useDesk();
  const [openSet, setOpenSet] = useState<string | undefined>();
  const shownName = useLast(openSet);
  const shownSet = ipsets?.find((s) => s.name === shownName);
  const entries = (s: FirewallIpset) => (
    <SetEntries
      scope={scope}
      set={s}
      block={block}
      onAdd={() => setSheet({ kind: "entry", set: s.name })}
      onRemove={(cidr) => setPending({ kind: "entry", set: s.name, cidr })}
      onDelete={() => setPending({ kind: "set", set: s.name, entries: true })}
    />
  );
  const none = <span className="text-fg-3">-</span>;

  return (
    <>
      <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
        <Section
          title="Aliases"
          action={
            <SectionButton onClick={() => setSheet({ kind: "alias" })} disabled={!!block}>
              Add alias
            </SectionButton>
          }
        >
          {!aliases ? (
            desk ? <DataTable label="Aliases" rows={undefined} skeleton={2} rowKey={() => ""} columns={[{ key: "name", label: "Name", render: () => null }]} /> : <Skeleton className="h-14 rounded-card" />
          ) : aliases.length === 0 ? (
            <EmptyState icon={<Tags size={22} aria-hidden />} title="No aliases" description="An alias names an address, to use it in rules by name." />
          ) : desk ? (
            <DataTable
              label="Aliases"
              rows={aliases}
              rowKey={(a) => a.name}
              columns={[
                { key: "name", label: "Name", sort: (a) => a.name, render: (a) => <span className="font-mono">{a.name}</span> },
                { key: "cidr", label: "Address", sort: (a) => a.cidr, render: (a) => <span tabIndex={-1} className="select-text font-mono">{a.cidr}</span> },
                { key: "comment", label: "Comment", render: (a) => a.comment ?? none },
              ]}
              actionsClass="w-16"
              actions={(a) => (
                <IconButton label={`Delete alias ${a.name}`} icon={<Trash2 size={16} />} className="size-8" disabled={!!block} onClick={() => setPending({ kind: "alias", alias: a })} />
              )}
            />
          ) : (
            <Card pad="none">
              {aliases.map((a) => (
                <ListRow
                  key={a.name}
                  title={<span className="font-mono">{a.name}</span>}
                  subtitle={<span tabIndex={-1} className="select-text font-mono">{a.cidr}</span>}
                  trailing={a.comment ? <span tabIndex={-1} className="max-w-32 select-text truncate text-13 text-fg-2">{a.comment}</span> : undefined}
                  action={<IconButton label={`Delete alias ${a.name}`} icon={<Trash2 size={18} aria-hidden />} disabled={!!block} onClick={() => setPending({ kind: "alias", alias: a })} />}
                />
              ))}
            </Card>
          )}
        </Section>

        <Section
          title="IP sets"
          action={
            <SectionButton onClick={() => setSheet({ kind: "set" })} disabled={!!block}>
              Add IP set
            </SectionButton>
          }
        >
          {!ipsets ? (
            desk ? <DataTable label="IP sets" rows={undefined} skeleton={2} rowKey={() => ""} columns={[{ key: "name", label: "Name", render: () => null }]} /> : <Skeleton className="h-14 rounded-card" />
          ) : ipsets.length === 0 ? (
            <EmptyState icon={<Tags size={22} aria-hidden />} title="No IP sets" description="An IP set groups addresses; a rule names it as +name." />
          ) : desk ? (
            <DataTable
              label="IP sets"
              rows={ipsets}
              rowKey={(s) => s.name}
              onOpen={(s) => setOpenSet(s.name)}
              columns={[
                { key: "name", label: "Name", sort: (s) => s.name, render: (s) => <span className="font-mono">+{s.name}</span> },
                { key: "comment", label: "Comment", render: (s) => s.comment ?? none },
              ]}
              actions={(s) => (
                <>
                  <IconButton label={`Add address to ${s.name}`} icon={<Plus size={16} />} className="size-8" disabled={!!block} onClick={() => setSheet({ kind: "entry", set: s.name })} />
                  <IconButton label={`Delete IP set ${s.name}`} icon={<Trash2 size={16} />} className="size-8" disabled={!!block} onClick={() => setPending({ kind: "set", set: s.name, entries: true })} />
                </>
              )}
            />
          ) : (
            <Card pad="none">
              {ipsets.map((s) => (
                <Expandable key={s.name} title={<span className="font-mono">+{s.name}</span>} subtitle={s.comment ?? "IP set"}>
                  {entries(s)}
                </Expandable>
              ))}
            </Card>
          )}
          {block && (
            <Notice tone="blocked" className="mt-2">
              {block}
            </Notice>
          )}
        </Section>
      </div>

      {desk && shownSet && (
        <BottomSheet desktopMode="drawer" open={openSet !== undefined} onClose={() => setOpenSet(undefined)} title={<span className="font-mono">+{shownSet.name}</span>} subtitle={shownSet.comment ?? "IP set"}>
          {entries(shownSet)}
        </BottomSheet>
      )}

      <CreateSheet
        open={sheet?.kind === "alias"}
        onClose={() => setSheet(undefined)}
        title="Add alias"
        subtitle={subtitle}
        block={block}
        submitLabel="Add alias"
        fields={[
          nameField("Name", aliasNames),
          { key: "cidr", label: "Address or CIDR", mono: true, placeholder: "10.20.0.20", validate: cidrError },
          commentField,
        ]}
        onSubmit={(v) => createGuestAlias(g, v.name!, v.cidr!, v.comment ?? "")}
      />
      <CreateSheet
        open={sheet?.kind === "set"}
        onClose={() => setSheet(undefined)}
        title="Add IP set"
        subtitle={subtitle}
        block={block}
        submitLabel="Add IP set"
        fields={[nameField("Name", setNames), commentField]}
        onSubmit={(v) => createGuestIpset(g, v.name!, v.comment ?? "")}
      />
      <CreateSheet
        open={sheet?.kind === "entry"}
        onClose={() => setSheet(undefined)}
        title={`Add to +${sheet?.kind === "entry" ? sheet.set : ""}`}
        subtitle={subtitle}
        block={block}
        submitLabel="Add address"
        fields={[{ key: "cidr", label: "Address or CIDR", mono: true, placeholder: "203.0.113.0/24", validate: cidrError }, commentField]}
        onSubmit={(v) => (sheet?.kind === "entry" ? addIpsetEntry(g, sheet.set, v.cidr!, v.comment ?? "") : Promise.resolve())}
      />

      <ConfirmSheet
        open={!!pending}
        onClose={() => setPending(undefined)}
        onConfirm={() =>
          pending?.kind === "alias"
            ? deleteGuestAlias(g, pending.alias)
            : pending?.kind === "set"
              ? deleteGuestIpset(g, pending.set)
              : pending?.kind === "entry"
                ? removeIpsetEntry(g, pending.set, pending.cidr)
                : undefined
        }
        title={pending?.kind === "alias" ? "Delete alias?" : pending?.kind === "set" ? "Delete IP set?" : "Remove address?"}
        subject={
          <span className="font-mono">{pending?.kind === "alias" ? pending.alias.name : pending?.kind === "set" ? `+${pending.set}` : pending?.kind === "entry" ? pending.cidr : ""}</span>
        }
        subjectDetail={pending?.kind === "entry" ? <Meta items={[`from +${pending.set}`, who]} /> : who}
        message={
          pending?.kind === "alias"
            ? "Rules that name this alias no longer match anything until an alias with this name exists again."
            : pending?.kind === "set"
              ? "Removes every address in the set, then the set. Rules that name it stay in the rule list and no longer match anything; delete or edit them too."
              : "Rules that name this set no longer match this address."
        }
        confirmLabel={pending?.kind === "alias" ? "Delete alias" : pending?.kind === "set" ? "Delete IP set" : "Remove address"}
        tone="danger"
        blocked={block}
      />
    </>
  );
}
