/** Firewall building blocks shared by the guest and node screens: rule rows, the rule
 *  detail sheet and security groups (read-only views; the guest screen adds its edit
 *  actions around them). */
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import {
  actionTone,
  formatAddress,
  isGroupRule,
  ruleAddresses,
  ruleDirection,
  ruleDirectionLong,
  ruleEnabled,
  ruleMatch,
  sortRules,
} from "../../lib/firewall.ts";
import type { FirewallRule } from "../../lib/firewall.ts";
import { useSecurityGroupRules } from "../../lib/firewall-queries.ts";
import { BottomSheet, Card, DataTable, KeyValue, ListRow, Meta, Skeleton, StatusBadge, StatusDot, TONE_SOFT } from "../ui/index.ts";
import { useDesk } from "../../lib/media.ts";
import { Notice } from "../guest/shared.tsx";
import { useLast } from "../../lib/hooks.ts";

/** ACCEPT / DROP / REJECT (or a group name) as a coloured word: never colour alone. */
export function ActionBadge({ action, muted }: { action: string; /** Grey: a rule that is off. */ muted?: boolean }) {
  return (
    <span
      className={cx(
        "inline-flex h-5 shrink-0 items-center rounded-chip px-1.5 text-2xs font-semibold tracking-wide",
        TONE_SOFT[muted ? "off" : actionTone(action)],
      )}
    >
      {action}
    </span>
  );
}

/** "DROP" with "(default)" when Proxmox falls back to it. Plain: dropping incoming traffic is
 *  the normal policy, not something to act on. */
export function PolicyValue({ value, isDefault }: { value: string; isDefault: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-mono">{value}</span>
      {isDefault && <span className="text-13 text-fg-3">default</span>}
    </span>
  );
}

/** On/off state of a firewall as a badge with a word. */
export function EnabledBadge({ on }: { on: boolean }) {
  return <StatusBadge tone={on ? "ok" : "off"} label={on ? "enabled" : "disabled"} />;
}

function RuleRow({ r, onOpen }: { r: FirewallRule; onOpen?: (r: FirewallRule) => void }) {
  const enabled = ruleEnabled(r);
  const group = isGroupRule(r);
  const addresses = ruleAddresses(r);
  const sub = [addresses, r.comment].filter(Boolean);
  return (
    <ListRow
      onClick={onOpen ? () => onOpen(r) : undefined}
      align="start"
      leading={
        <span className={cx("mt-0.5 w-11 shrink-0 font-mono text-2xs leading-5", enabled ? "text-fg-2" : "text-fg-3")}>
          <span className="num block text-fg-3">#{r.pos}</span>
          {group ? "" : ruleDirection(r.type)}
        </span>
      }
      title={
        <span className={cx("flex min-w-0 items-center gap-2", !enabled && "text-fg-3")}>
          <ActionBadge action={group ? "GROUP" : r.action} muted={!enabled} />
          <span className={cx("truncate", group ? "font-medium" : "font-mono text-14", !enabled && "line-through decoration-fg-3")}>
            {group ? r.action : ruleMatch(r)}
          </span>
        </span>
      }
      subtitle={sub.length ? <span className={cx(!enabled && "text-fg-3")}><Meta items={sub} /></span> : undefined}
      trailing={enabled ? undefined : <span className="text-13 text-fg-2">off</span>}
      chevron={!!onOpen}
    />
  );
}

/** Rules in evaluation order. Disabled rules stay in place, struck through and marked "off". */
export function RuleList({ rules, onOpen, className }: { rules: readonly FirewallRule[]; onOpen?: (r: FirewallRule) => void; className?: string }) {
  return (
    <Card pad="none" className={className}>
      {sortRules(rules).map((r) => (
        <RuleRow key={`${r.pos}-${r.digest ?? ""}`} r={r} onOpen={onOpen} />
      ))}
    </Card>
  );
}

/** A rule's facts for the table: a dash where it says nothing. */
const dash = <span className="text-fg-3">-</span>;
const mono = (v: string | undefined) => (v ? <span className="font-mono" title={v}>{v}</span> : dash);

/** Rules as a table for `desk:`, in evaluation order (so no column sorts). The narrower the
 *  table, the fewer of the less telling columns. */
export function RuleTable({
  rules,
  onOpen,
  actions,
  actionsClass,
  onMenu,
}: {
  /** undefined: still loading. */
  rules: readonly FirewallRule[] | undefined;
  onOpen?: (r: FirewallRule) => void;
  actions?: (r: FirewallRule) => ReactNode;
  actionsClass?: string;
  onMenu?: (r: FirewallRule) => void;
}) {
  return (
    <DataTable
      label="Firewall rules"
      rows={rules && sortRules(rules)}
      rowKey={(r) => `${r.pos}-${r.digest ?? ""}`}
      onOpen={onOpen}
      muted={(r) => !ruleEnabled(r)}
      skeleton={3}
      {...(actions ? { actions } : {})}
      {...(actionsClass ? { actionsClass } : {})}
      {...(onMenu ? { onMenu } : {})}
      columns={[
        {
          key: "pos",
          label: "#",
          className: "w-16",
          render: (r) => (
            <span className="num">
              <span className="sr-only">Rule </span>#{r.pos}
              <span className="sr-only">: {ruleMatch(r)}</span>
            </span>
          ),
        },
        {
          key: "on",
          label: "State",
          className: "w-18",
          render: (r) => (
            <span className="flex items-center gap-1.5">
              <StatusDot tone={ruleEnabled(r) ? "ok" : "off"} status={ruleEnabled(r) ? "enabled" : "disabled"} />
              {ruleEnabled(r) ? "on" : "off"}
            </span>
          ),
        },
        { key: "dir", label: "Dir", className: "w-14", render: (r) => (isGroupRule(r) ? dash : <span className="font-mono text-2xs">{ruleDirection(r.type)}</span>) },
        { key: "action", label: "Action", className: "w-24", render: (r) => <ActionBadge action={isGroupRule(r) ? "GROUP" : r.action} muted={!ruleEnabled(r)} /> },
        { key: "macro", label: "Macro", className: "w-28", render: (r) => mono(isGroupRule(r) ? r.action : r.macro) },
        { key: "proto", label: "Protocol", className: "hidden w-20 @3xl:table-cell", render: (r) => mono([r.proto, r["icmp-type"]].filter(Boolean).join(" ")) },
        { key: "source", label: "Source", render: (r) => mono(formatAddress(r.source)) },
        { key: "dest", label: "Destination", render: (r) => mono(formatAddress(r.dest)) },
        { key: "dport", label: "Dest port", className: "w-24", render: (r) => mono([r.dport, r.sport && `from ${r.sport}`].filter(Boolean).join(" ")) },
        { key: "iface", label: "Interface", className: "hidden w-24 @6xl:table-cell", render: (r) => mono(r.iface) },
        { key: "log", label: "Log", className: "hidden w-20 @7xl:table-cell", render: (r) => (r.log && r.log !== "nolog" ? r.log : dash) },
        { key: "comment", label: "Comment", className: "hidden @5xl:table-cell", render: (r) => (r.comment ? <span title={r.comment}>{r.comment}</span> : dash) },
      ]}
    />
  );
}

/** Every field of one rule, plus optional actions (the guest screen's enable switch). */
export function RuleSheet({
  rule,
  onClose,
  subtitle,
  children,
}: {
  rule: FirewallRule | undefined;
  onClose: () => void;
  subtitle?: ReactNode;
  children?: ReactNode;
}) {
  // Keep the last rule while the sheet animates out.
  const r = useLast(rule);
  if (!r) return null;
  const group = isGroupRule(r);
  return (
    <BottomSheet pad="none" desktopMode="drawer" open={!!rule} onClose={onClose} title={`Rule #${r.pos}`} subtitle={subtitle}>
      <div className="flex flex-wrap items-center gap-2 px-gutter pb-3">
        <ActionBadge action={group ? "GROUP" : r.action} />
        <EnabledBadge on={ruleEnabled(r)} />
      </div>
      <KeyValue
        className="border-y border-line"
        items={[
          { label: "Direction", value: ruleDirectionLong(r.type) },
          group ? { label: "Group", value: r.action, mono: true } : { label: "Action", value: r.action },
          !group && { label: "Match", value: ruleMatch(r), mono: true, wrap: true },
          { label: "Source", value: formatAddress(r.source), mono: !!r.source, wrap: true },
          { label: "Destination", value: formatAddress(r.dest), mono: !!r.dest, wrap: true },
          !!r.iface && { label: "Interface", value: r.iface, mono: true },
          !!r.log && r.log !== "nolog" && { label: "Log level", value: r.log },
          !!r.comment && { label: "Comment", value: r.comment, wrap: true },
        ]}
      />
      {children}
    </BottomSheet>
  );
}

/** Rows that open and close in place (security groups, IP sets). */
export function Expandable({ title, subtitle, children }: { title: ReactNode; subtitle?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="pressable flex min-h-14 w-full items-center gap-3 px-gutter py-2.5 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-15 font-medium">{title}</span>
          {subtitle && <span className="block truncate text-13 text-fg-2">{subtitle}</span>}
        </span>
        <ChevronDown size={18} className={cx("shrink-0 text-fg-3 transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && <div className="px-gutter pb-3">{children}</div>}
    </div>
  );
}

function GroupRules({ group, onOpen }: { group: string; onOpen: (r: FirewallRule) => void }) {
  const q = useSecurityGroupRules(group, true);
  if (!q.data) return q.isError ? <p className="text-13 text-err">Could not read this group.</p> : <Skeleton className="h-14 rounded-control" />;
  if (q.data.length === 0) return <p className="text-13 text-fg-2">This group has no rules.</p>;
  return <RuleList rules={q.data} onOpen={onOpen} className="rounded-control bg-surface-2" />;
}

type Group = { name: string; comment?: string; note?: string };

/** Security groups, each expandable to its rules; at `desk:` a table with a drawer. */
export function GroupList({ groups }: { groups: Group[] }) {
  const [picked, setPicked] = useState<{ group: string; rule: FirewallRule } | undefined>();
  const [open, setOpen] = useState<string | undefined>();
  const shown = useLast(open);
  const desk = useDesk();
  return (
    <>
      {desk ? (
        <DataTable
          label="Security groups"
          rows={groups}
          rowKey={(g) => g.name}
          onOpen={(g) => setOpen(g.name)}
          columns={[
            { key: "name", label: "Group", className: "w-64", sort: (g) => g.name, render: (g) => <span className="font-mono">{g.name}</span> },
            { key: "note", label: "Used", className: "w-64", render: (g) => g.note ?? dash },
            { key: "comment", label: "Comment", sort: (g) => g.comment, render: (g) => g.comment ?? dash },
          ]}
        />
      ) : (
        <Card pad="none">
          {groups.map((g) => (
            <Expandable key={g.name} title={<span className="font-mono">{g.name}</span>} subtitle={g.note || g.comment ? <Meta items={[g.note, g.comment]} /> : undefined}>
              <GroupRules group={g.name} onOpen={(rule) => setPicked({ group: g.name, rule })} />
            </Expandable>
          ))}
        </Card>
      )}
      {desk && shown && (
        <BottomSheet desktopMode="drawer" open={!!open} onClose={() => setOpen(undefined)} title={<span className="font-mono">{shown}</span>} subtitle="Security group">
          <GroupRules group={shown} onOpen={(rule) => setPicked({ group: shown, rule })} />
        </BottomSheet>
      )}
      <RuleSheet rule={picked?.rule} onClose={() => setPicked(undefined)} subtitle={picked ? `Security group ${picked.group}` : undefined} />
    </>
  );
}

/** A standing note on what PocketPVE does not edit here. */
export function ReadOnlyRulesNote({ children }: { children: ReactNode }) {
  return <Notice className="mt-1">{children}</Notice>;
}
