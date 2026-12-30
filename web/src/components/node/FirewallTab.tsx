import { ShieldOff } from "lucide-react";
import { useMemo, useState } from "react";
import { firewallEnabled, firewallPolicy, referencedGroups, rulesSummary } from "../../lib/firewall.ts";
import type { FirewallRule } from "../../lib/firewall.ts";
import { useClusterFirewallOptions, useFirewallOptions, useFirewallRules, useSecurityGroups } from "../../lib/firewall-queries.ts";
import type { FirewallScope } from "../../lib/firewall-queries.ts";
import type { FwLogLine } from "../../lib/firewall-log.ts";
import { pvePath } from "../../lib/api.ts";
import { useDesk } from "../../lib/media.ts";
import { GUEST_KIND, guestName } from "../../lib/guests.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { After, Card, EmptyState, ErrorState, Freshness, KeyValue, Section, Segmented, SkeletonKeyValue, SkeletonRows } from "../ui/index.ts";
import { BlockIpSheet } from "../firewall/BlockIpSheet.tsx";
import type { BlockTarget } from "../firewall/BlockIpSheet.tsx";
import { FirewallLog } from "../firewall/FirewallLog.tsx";
import { EnabledBadge, GroupList, PolicyValue, ReadOnlyRulesNote, RuleList, RuleSheet, RuleTable } from "../firewall/parts.tsx";
import { Notice } from "../guest/shared.tsx";
import { useUrlParam } from "./url.ts";

type View = "rules" | "log";
const VIEWS: readonly View[] = ["rules", "log"];

/** Datacenter and node firewall, read-only: PocketPVE offers no writes to them. The log
 *  can block a source address on the GUEST a line belongs to (a guest-level write). */
export function FirewallTab({ node }: { node: string }) {
  const [view, setView] = useUrlParam<View>("fw", "rules", VIEWS);
  const me = useSession();
  const guests = useGuests().data;
  const [blocking, setBlocking] = useState<{ target: BlockTarget; ip: string; block: string | undefined } | undefined>();

  const guestOf = (l: FwLogLine) => (l.vmid ? guests?.find((x) => x.vmid === l.vmid && x.node === node) : undefined);
  const blockFor = (l: FwLogLine) => {
    const g = guestOf(l);
    if (!g) return undefined;
    return { label: `DROP it on ${guestName(g)} (${GUEST_KIND[g.type].short} ${g.vmid}), not on the node`, blocked: mutationBlock(me, g.vmid) };
  };
  const onBlock = (l: FwLogLine, ip: string) => {
    const g = guestOf(l);
    if (!g) return;
    setBlocking({ target: { g: { node: g.node, type: g.type, vmid: g.vmid }, name: guestName(g), who: `${GUEST_KIND[g.type].short} ${g.vmid}` }, ip, block: mutationBlock(me, g.vmid) });
  };

  return (
    <div>
      <Segmented<View>
        label="Firewall sections"
        className="mb-4 w-full desk:max-w-md"
        items={[
          { value: "rules", label: "Rules" },
          { value: "log", label: "Log" },
        ]}
        value={view}
        onChange={(v) => setView(v)}
      />
      {view === "rules" ? (
        <NodeRules node={node} />
      ) : (
        <div>
          <FirewallLog
            path={pvePath("nodes", node, "firewall", "log")}
            blockFor={blockFor}
            onBlock={onBlock}
            emptyHint="Packets are logged only when a log level is set: in the node's or a guest's firewall options, or on a rule."
          />
          <Notice className="mt-3">Blocking from here adds the rule to the guest the line belongs to. Host lines (guest 0) cannot be blocked: the node firewall is read-only.</Notice>
        </div>
      )}
      <BlockIpSheet open={!!blocking} onClose={() => setBlocking(undefined)} target={blocking?.target} ip={blocking?.ip} block={blocking?.block} />
    </div>
  );
}

function NodeRules({ node }: { node: string }) {
  const scope = useMemo<FirewallScope>(() => ({ kind: "node", node }), [node]);
  const cluster = useClusterFirewallOptions();
  const options = useFirewallOptions(scope);
  const rules = useFirewallRules(scope);
  const groups = useSecurityGroups();
  const [picked, setPicked] = useState<FirewallRule | undefined>();
  const desk = useDesk();

  const clusterOn = cluster.data ? firewallEnabled(cluster.data) : undefined;
  const nodeOn = options.data ? firewallEnabled(options.data, true) : undefined;
  const policyForward = cluster.data?.policy_forward ? firewallPolicy(cluster.data, "forward") : undefined;
  const list = rules.data ?? [];
  const used = referencedGroups(list);
  const groupRows = (groups.data ?? []).map((g) => ({
    name: g.group,
    comment: g.comment,
    note: used.includes(g.group) ? "used by node rules" : undefined,
  }));
  // A rule may name a group that no longer exists: still list it.
  for (const name of used) if (!groupRows.some((g) => g.name === name)) groupRows.push({ name, comment: undefined, note: "used by node rules, not defined" });

  return (
    <div>
      <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
        <Section title="Datacenter" action={<Freshness className="text-xs" updatedAt={cluster.dataUpdatedAt} stale={cluster.isError} />}>
          {!cluster.data ? (
            cluster.isError ? (
              <ErrorState error={cluster.error} onRetry={() => void cluster.refetch()} retrying={cluster.isFetching} />
            ) : (
              <Card pad="none">
                <SkeletonKeyValue count={4} />
              </Card>
            )
          ) : (
            <Card pad="none">
              <KeyValue
                items={[
                  { label: "Firewall", value: <EnabledBadge on={!!clusterOn} /> },
                  { label: "Input policy", value: <PolicyValue {...firewallPolicy(cluster.data, "in")} /> },
                  { label: "Output policy", value: <PolicyValue {...firewallPolicy(cluster.data, "out")} /> },
                  policyForward && { label: "Forward policy", value: <PolicyValue {...policyForward} /> },
                ]}
              />
            </Card>
          )}
          {clusterOn === false && (
            <Notice className="mt-2">
              While the datacenter firewall is off, no firewall rules are applied: not the node&apos;s, not any guest&apos;s.
            </Notice>
          )}
        </Section>

        <Section title={`Node ${node}`}>
          {!options.data ? (
            options.isError ? (
              <ErrorState error={options.error} onRetry={() => void options.refetch()} retrying={options.isFetching} />
            ) : (
              <Card pad="none">
                <SkeletonKeyValue count={2} />
              </Card>
            )
          ) : (
            <Card pad="none">
              <KeyValue
                items={[
                  { label: "Firewall", value: <EnabledBadge on={!!nodeOn} /> },
                  !!options.data.log_level_in && { label: "Log incoming", value: String(options.data.log_level_in) },
                ]}
              />
            </Card>
          )}
        </Section>
      </div>

      <Section title="Node rules" action={rules.data && list.length > 0 ? <span className="num text-xs text-fg-3">{rulesSummary(list)}</span> : undefined}>
        {!rules.data ? (
          rules.isError ? (
            <ErrorState error={rules.error} onRetry={() => void rules.refetch()} retrying={rules.isFetching} />
          ) : desk ? (
            <RuleTable rules={undefined} />
          ) : (
            <Card pad="none">
              <SkeletonRows count={3} />
            </Card>
          )
        ) : list.length === 0 ? (
          <EmptyState icon={<ShieldOff size={22} aria-hidden />} title="No node rules" description="The datacenter rules and policies apply to the host." />
        ) : desk ? (
          <RuleTable rules={list} onOpen={setPicked} />
        ) : (
          <RuleList rules={list} onOpen={setPicked} />
        )}
      </Section>

      <After ready={(!!rules.data || rules.isError) && !groups.isPending}>
        {groupRows.length > 0 && (
          <Section title="Security groups">
            <GroupList groups={groupRows} />
          </Section>
        )}

        <ReadOnlyRulesNote>
          The datacenter and node firewall are read-only here. Options, rules and security groups are changed in the Proxmox web interface.
        </ReadOnlyRulesNote>
      </After>

      <RuleSheet rule={picked} onClose={() => setPicked(undefined)} subtitle={`Node ${node}`} />
    </div>
  );
}
