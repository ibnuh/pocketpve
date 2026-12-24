/** Firewall building blocks shared by the guest and node screens: rule rows, the rule
 *  detail sheet and security groups (read-only views; the guest screen adds its edit
 *  actions around them). */
import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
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
import { BottomSheet, Card, KeyValue, ListRow, Meta, Skeleton, StatusBadge, TONE_SOFT } from "../ui/index.ts";
import { Notice } from "../guest/shared.tsx";

/** ACCEPT / DROP / REJECT (or a group name) as a coloured word: never colour alone. */
export function ActionBadge({ action, muted, className }: { action: string; /** Grey: a rule that is off. */ muted?: boolean; className?: string }) {
  return (
    <span
      className={cx(
        "inline-flex h-5 shrink-0 items-center rounded-chip px-1.5 text-2xs font-semibold tracking-wide",
        TONE_SOFT[muted ? "off" : actionTone(action)],
        className,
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
export function EnabledBadge({ on, offLabel = "disabled" }: { on: boolean; offLabel?: string }) {
  return <StatusBadge tone={on ? "ok" : "off"} label={on ? "enabled" : offLabel} />;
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
  const last = useRef(rule);
  if (rule) last.current = rule;
  const r = rule ?? last.current;
  if (!r) return null;
  const group = isGroupRule(r);
  return (
    <BottomSheet pad="none" open={!!rule} onClose={onClose} title={`Rule #${r.pos}`} subtitle={subtitle}>
      <div className="flex flex-wrap items-center gap-2 px-gutter pb-3">
        <ActionBadge action={group ? "GROUP" : r.action} />
        <StatusBadge tone={ruleEnabled(r) ? "ok" : "off"} label={ruleEnabled(r) ? "enabled" : "disabled"} />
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
export function Expandable({ title, subtitle, trailing, children }: { title: ReactNode; subtitle?: ReactNode; trailing?: ReactNode; children: (open: boolean) => ReactNode }) {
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
        {trailing}
        <ChevronDown size={18} className={cx("shrink-0 text-fg-3 transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && <div className="px-gutter pb-3">{children(open)}</div>}
    </div>
  );
}

function GroupRules({ group, onOpen }: { group: string; onOpen: (r: FirewallRule) => void }) {
  const q = useSecurityGroupRules(group, true);
  if (!q.data) return q.isError ? <p className="text-13 text-err">Could not read this group.</p> : <Skeleton className="h-14 rounded-control" />;
  if (q.data.length === 0) return <p className="text-13 text-fg-2">This group has no rules.</p>;
  return <RuleList rules={q.data} onOpen={onOpen} className="rounded-control bg-surface-2" />;
}

/** Security groups, each expandable to its rules. */
export function GroupList({ groups }: { groups: { name: string; comment?: string; note?: string }[] }) {
  const [picked, setPicked] = useState<{ group: string; rule: FirewallRule } | undefined>();
  return (
    <>
      <Card pad="none">
        {groups.map((g) => (
          <Expandable key={g.name} title={<span className="font-mono">{g.name}</span>} subtitle={g.note || g.comment ? <Meta items={[g.note, g.comment]} /> : undefined}>
            {() => <GroupRules group={g.name} onOpen={(rule) => setPicked({ group: g.name, rule })} />}
          </Expandable>
        ))}
      </Card>
      <RuleSheet rule={picked?.rule} onClose={() => setPicked(undefined)} subtitle={picked ? `Security group ${picked.group}` : undefined} />
    </>
  );
}

/** A standing note on what PocketPVE does not edit here. */
export function ReadOnlyRulesNote({ children }: { children?: ReactNode }) {
  return (
    <Notice className="mt-1">{children ?? "Rules are added and edited in the Proxmox web interface (Firewall panel)."}</Notice>
  );
}
