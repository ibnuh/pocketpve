import { Database, Info, ShieldCheck, TriangleAlert } from "lucide-react";
import { cephTone, clusterMembers, haTone, lrmTone, sidGuest } from "../../lib/cluster.ts";
import type { ClusterMember, HaRule } from "../../lib/cluster.ts";
import {
  useCephPools,
  useCephStatus,
  useHaResources,
  useHaRules,
  useHaStatus,
  useIsCluster,
  useLocalNode,
  useMayHaveCeph,
  useNodes,
} from "../../lib/cluster-queries.ts";
import { formatBytes, formatBytesPair, formatPercent, formatUptime, ratio } from "../../lib/format.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import { useClusterStatus } from "../../lib/node-queries.ts";
import { useDesk } from "../../lib/media.ts";
import { useGuests } from "../../lib/queries.ts";
import { After, Card, DataTable, ErrorState, Gap, KeyValue, Meta, ListRow, Meter, MeterRow, Section, SkeletonKeyValue, SkeletonRows, StatusBadge, StatusDot } from "../ui/index.ts";
import { useSettled } from "../node/layout-memory.ts";

/** HA and Ceph are changed in the PVE web UI on purpose: fencing and rebalancing surprises
 *  are not something to trigger from a phone. */
function ReadOnlyHint({ children }: { children: string }) {
  return (
    <p className="mt-2 flex gap-1.5 px-1 text-xs leading-snug text-fg-3">
      <Info size={13} className="mt-px shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/** KeyValue facts in two columns at `desk:`, so that no label sits far from its value. */
const FACTS = "desk:grid desk:grid-cols-2 desk:gap-x-8 desk:divide-y-0 desk:py-1";
const none = <span className="text-fg-3">-</span>;

// ---------------------------------------------------------------------------------------
// Cluster
// ---------------------------------------------------------------------------------------

/** The nodes as a table, at `desk:`. */
function NodeTable({ members, local, loading }: { members: ClusterMember[]; local: string | undefined; loading: boolean }) {
  const nodes = new Map((useNodes() ?? []).map((n) => [n.node, n]));
  const live = (m: ClusterMember) => (m.online && m.name ? nodes.get(m.name) : undefined);
  const load = (label: string, value: number | undefined) =>
    value === undefined ? (
      none
    ) : (
      <span className="flex items-center gap-2">
        <Meter value={value} label={label} warnAt={0.8} critAt={0.95} className="w-full max-w-32" />
        <span className="num w-10 shrink-0 text-right">{formatPercent(value, 0)}</span>
      </span>
    );
  return (
    <DataTable
      label="Cluster nodes"
      className="mt-3"
      rows={members}
      rowKey={(m) => m.id ?? m.name ?? ""}
      to={(m) => (m.name === local || !m.name ? "/node" : `/node?node=${encodeURIComponent(m.name)}`)}
      columns={[
        {
          key: "name",
          label: "Node",
          className: "w-44",
          sort: (m) => m.name,
          render: (m) => (
            <span className="flex items-center gap-2.5">
              <StatusDot tone={m.online ? "ok" : "err"} status={m.online ? "online" : "offline"} />
              <span className="truncate font-mono">{m.name}</span>
              {m.name === local && <span className="shrink-0 text-xs font-normal text-fg-2">this node</span>}
            </span>
          ),
        },
        { key: "state", label: "State", className: "w-24", sort: (m) => (m.online ? "online" : "offline"), render: (m) => (m.online ? "online" : <span className="text-err">offline</span>) },
        // The address comes from cluster/status, later than the rows.
        { key: "ip", label: "Address", className: "w-36", sort: (m) => m.ip, render: (m) => (loading ? "\u00a0" : m.ip ? <span className="num font-mono">{m.ip}</span> : none) },
        { key: "cpu", label: "CPU", sort: (m) => live(m)?.cpu, render: (m) => load(`${m.name} CPU`, live(m)?.cpu) },
        { key: "mem", label: "Memory", sort: (m) => ratio(live(m)?.mem, live(m)?.maxmem), render: (m) => load(`${m.name} memory`, ratio(live(m)?.mem, live(m)?.maxmem)) },
        {
          key: "uptime",
          label: "Uptime",
          align: "right",
          className: "w-24",
          sort: (m) => live(m)?.uptime,
          render: (m) => (live(m)?.uptime ? formatUptime(live(m)!.uptime!, true) : none),
        },
      ]}
    />
  );
}

export function ClusterCard() {
  const status = useClusterStatus();
  const nodes = useNodes() ?? [];
  const local = useLocalNode();
  const desk = useDesk();
  const cluster = status.data?.find((x) => x.type === "cluster");
  // The list is as long as it will be before cluster/status answers.
  const loading = !status.data && !status.isError;
  const members = clusterMembers(status.data, nodes);
  if (members.length < 2 && nodes.length < 2) return null;
  const online = members.filter((n) => n.online).length;
  const uptime = new Map(nodes.map((n) => [n.node, n]));
  return (
    <Section title="Cluster">
      <Card pad="none">
        {loading ? (
          <SkeletonKeyValue count={4} className={FACTS} />
        ) : !status.data ? (
          <ErrorState error={status.error} onRetry={() => void status.refetch()} retrying={status.isFetching} title="Could not read the cluster status" />
        ) : (
        <KeyValue
          className={FACTS}
          items={[
            { label: "Name", value: cluster?.name, mono: true },
            {
              label: "Quorum",
              value: cluster ? <StatusBadge tone={cluster.quorate ? "ok" : "err"} label={cluster.quorate ? "quorate" : "no quorum"} /> : undefined,
            },
            {
              label: "Nodes online",
              value: (
                <span className={online < members.length ? "text-warn" : undefined}>
                  {online} of {members.length}
                </span>
              ),
            },
            cluster?.version !== undefined && { label: "Config version", value: String(cluster.version) },
          ]}
        />
        )}
      </Card>
      {desk ? (
        <NodeTable members={members} local={local} loading={loading} />
      ) : (
        <Card pad="none" className="mt-3">
          {members.map((n) => {
            const r = n.name ? uptime.get(n.name) : undefined;
            return (
              <ListRow
                key={n.id ?? n.name}
                to={n.name === local || !n.name ? "/node" : `/node?node=${encodeURIComponent(n.name)}`}
                chevron
                leading={<StatusDot tone={n.online ? "ok" : "err"} status={n.online ? "online" : "offline"} />}
                title={
                  <span className="font-mono">{n.name}</span>
                }
                subtitle={
                  // The address comes first in the line and last over the network: the line is empty
                  // until then, or the rest of it would slide to the right.
                  loading ? "\u00a0" : <span className="num">
                    <Meta
                      items={[
                        !!n.ip && <span className="font-mono">{n.ip}</span>,
                        n.online ? !!r?.uptime && `up ${formatUptime(r.uptime, true)}` : "offline",
                        n.name === local && "this node",
                      ]}
                    />
                  </span>
                }
              />
            );
          })}
        </Card>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// HA
// ---------------------------------------------------------------------------------------


function ruleLine(r: HaRule): string {
  if (r.kind === "group") return `${r.strict ? "restricted to" : "prefers"} ${r.nodes.join(", ") || "any node"}`;
  if (r.kind === "node-affinity") return `${r.resources.join(", ")} ${r.strict ? "only on" : "prefer"} ${r.nodes.join(", ")}`;
  if (r.kind === "resource-affinity") return `${r.resources.join(", ")} ${r.affinity === "negative" ? "kept apart" : "kept together"}`;
  return r.resources.join(", ");
}

/** The HA answers. The card is drawn once all of them are in (or after a while without the
 *  slowest): one by one they would push each other down. */
function useHa() {
  const cluster = useIsCluster();
  const status = useHaStatus(cluster);
  const resources = useHaResources(cluster);
  const rules = useHaRules(cluster);
  const settled = useSettled(!cluster || !(status.isPending || resources.isPending || rules.isLoading), 2000);
  return { cluster, status, resources, rules, settled };
}

export function HaCard({ ha: { cluster, status, resources, rules, settled } }: { ha: ReturnType<typeof useHa> }) {
  const guests = useGuests().data;
  const desk = useDesk();
  if (!cluster) return null;
  const s = status.data;
  const res = resources.data ?? [];
  if (status.isError && resources.isError && !s && !resources.data) {
    // Without quorum this is what fails, so it must not just be missing.
    const retry = () => {
      void status.refetch();
      void resources.refetch();
    };
    return (
      <Section title="High availability">
        <Card pad="none">
          <ErrorState error={status.error} onRetry={retry} retrying={status.isFetching || resources.isFetching} />
        </Card>
      </Section>
    );
  }
  if (!settled || (!s && !resources.data)) {
    return (
      <Section title="High availability">
        <Card pad="none">
          <SkeletonRows count={3} />
        </Card>
      </Section>
    );
  }
  const name = (sid: string) => {
    const ref = sidGuest(sid);
    const g = ref && guests?.find((x) => x.type === ref.type && x.vmid === ref.vmid);
    return { ref, label: g?.name ?? (ref ? `${GUEST_KIND[ref.type].short} ${ref.vmid}` : sid) };
  };
  const services = new Map((s?.services ?? []).map((x) => [x.sid, x]));
  const masterOk = s?.master && /^active/.test(s.master.status);
  return (
    <Section title="High availability">
      <Card pad="none">
        <KeyValue
          className={FACTS}
          items={[
            s?.quorate !== undefined && {
              label: "Quorum",
              value: <StatusBadge tone={s.quorate ? "ok" : "err"} label={s.quorate ? "OK" : "no quorum"} />,
            },
            {
              label: "Manager",
              // Not known without the status: not the same as no manager.
              value: !s ? undefined : s.master ? (
                <span className={masterOk ? undefined : "text-warn"}>
                  <span className="font-mono">{s.master.node}</span><Gap />{s.master.status}
                </span>
              ) : res.length ? (
                <span className="text-warn">no active manager</span>
              ) : (
                "idle (no HA resources)"
              ),
              wrap: true,
            },
            !!s?.fencing && { label: "Fencing", value: s.fencing },
            { label: "Resources", value: resources.data ? String(res.length) : undefined },
          ]}
        />
      </Card>
      {s && s.lrms.length > 0 && (
        <Card pad="none" className="mt-3 desk:grid desk:grid-cols-2 desk:divide-y-0">
          {s.lrms.map((l) => {
            return (
              <ListRow
                key={l.node}
                leading={<StatusDot tone={lrmTone(l.status)} status={l.status} />}
                title={<span className="font-mono">{l.node}</span>}
                subtitle={`Local resource manager: ${l.status}`}
              />
            );
          })}
        </Card>
      )}
      {res.length > 0 && desk && (
        <DataTable
          label="HA resources"
          className="mt-3"
          rows={res}
          rowKey={(r) => r.sid}
          to={(r) => {
            const { ref } = name(r.sid);
            return ref && `/guests/${ref.type}/${ref.vmid}`;
          }}
          columns={[
            {
              key: "guest",
              label: "Resource",
              className: "w-64",
              sort: (r) => name(r.sid).label,
              render: (r) => {
                const state = services.get(r.sid)?.state || r.state;
                return (
                  <span className="flex items-center gap-2.5">
                    <StatusDot tone={haTone(state)} status={state} />
                    <span className="truncate">{name(r.sid).label}</span>
                  </span>
                );
              },
            },
            { key: "sid", label: "ID", sort: (r) => r.sid, render: (r) => <span className="num font-mono">{r.sid}</span> },
            { key: "node", label: "Node", sort: (r) => services.get(r.sid)?.node, render: (r) => services.get(r.sid)?.node ?? none },
            { key: "group", label: "Group", sort: (r) => r.group, render: (r) => r.group ?? none },
            { key: "state", label: "State", sort: (r) => services.get(r.sid)?.state || r.state, render: (r) => services.get(r.sid)?.state || r.state },
            { key: "wants", label: "Wants", render: (r) => r.state },
          ]}
        />
      )}
      {res.length > 0 && !desk && (
        <Card pad="none" className="mt-3">
          {res.map((r) => {
            const live = services.get(r.sid);
            const { ref, label } = name(r.sid);
            const state = live?.state || r.state;
            return (
              <ListRow
                key={r.sid}
                {...(ref ? { to: `/guests/${ref.type}/${ref.vmid}`, chevron: true } : {})}
                leading={<StatusDot tone={haTone(state)} status={state} />}
                title={label}
                subtitle={
                  <span className="num">
                    <span className="font-mono">{r.sid}</span>
                    {live?.node ? <><Gap />on {live.node}</> : null}
                    {r.group ? <><Gap />group {r.group}</> : null}
                  </span>
                }
                trailing={
                  <span className="text-right text-xs">
                    <span className="block text-fg">{state}</span>
                    {state !== r.state && <span className="block text-fg-3">wants {r.state}</span>}
                  </span>
                }
              />
            );
          })}
        </Card>
      )}
      {rules.data && rules.data.length > 0 && desk && (
        <DataTable
          label="HA rules"
          className="mt-3"
          rows={rules.data}
          rowKey={(r) => `${r.kind}/${r.id}`}
          muted={(r) => !!r.disabled}
          columns={[
            { key: "id", label: "Rule", className: "w-64", sort: (r) => r.id, render: (r) => <span className="font-mono">{r.id}</span> },
            { key: "kind", label: "Kind", className: "w-44", sort: (r) => r.kind, render: (r) => (r.kind === "group" ? "group" : r.kind.replace("-affinity", " affinity")) },
            { key: "line", label: "What it does", render: (r) => <span className="font-mono" title={ruleLine(r)}>{ruleLine(r)}</span> },
            { key: "state", label: "State", className: "w-28", render: (r) => (r.disabled ? "disabled" : "enabled") },
          ]}
        />
      )}
      {rules.data && rules.data.length > 0 && !desk && (
        <Card pad="none" className="mt-3">
          {rules.data.map((r) => (
            <ListRow
              key={`${r.kind}/${r.id}`}
              leading={<ShieldCheck size={18} className={r.disabled ? "text-fg-3" : "text-accent"} aria-hidden />}
              title={
                <span className="flex items-center gap-2">
                  <span className="truncate font-mono">{r.id}</span>
                  {r.disabled && <StatusBadge tone="off" label="disabled" />}
                </span>
              }
              subtitle={<span className="font-mono">{ruleLine(r)}</span>}
              trailing={<span className="text-xs text-fg-2">{r.kind === "group" ? "group" : r.kind.replace("-affinity", " affinity")}</span>}
            />
          ))}
        </Card>
      )}
      <ReadOnlyHint>Read-only here. Add, move or remove HA resources and rules in the PVE web UI.</ReadOnlyHint>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Ceph
// ---------------------------------------------------------------------------------------

export function CephCard() {
  const may = useMayHaveCeph();
  const local = useLocalNode();
  const ceph = useCephStatus(may);
  const pools = useCephPools(local, may && !!ceph.data);
  const c = ceph.data;
  // Ceph that does not answer is a different thing from no Ceph (`null`, below).
  if (c === undefined && ceph.isError) {
    return (
      <Section title="Ceph">
        <Card pad="none">
          <ErrorState error={ceph.error} onRetry={() => void ceph.refetch()} retrying={ceph.isFetching} />
        </Card>
      </Section>
    );
  }
  // No Ceph (the status call fails with "binary not installed"): show nothing at all.
  if (!c) return null;
  const tone = cephTone(c.health);
  const osdsDown = c.osds ? c.osds.total - c.osds.up : 0;
  const osdsOut = c.osds ? c.osds.total - c.osds.in : 0;
  const notClean = c.pgs ? c.pgs.total - c.pgs.clean : 0;
  const monsOut = c.mons.total !== undefined ? c.mons.total - c.mons.quorum.length : 0;
  return (
    <Section title="Ceph">
      <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
        <Card pad="none">
          <div className="flex items-center gap-3 px-gutter py-3">
            <Database size={20} className={tone === "ok" ? "text-ok" : tone === "err" ? "text-err" : "text-warn"} aria-hidden />
            <span className="min-w-0 flex-1 text-15 font-semibold">{c.health.replace("HEALTH_", "Health ")}</span>
            <StatusBadge tone={tone} label={tone === "ok" ? "healthy" : tone === "err" ? "error" : "warning"} />
          </div>
          {c.checks.map((ch) => (
            <div key={ch.name} className={`flex gap-2 px-gutter py-2.5 text-13 leading-snug ${ch.severity === "HEALTH_ERR" ? "text-err" : "text-warn"}`}>
              <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span tabIndex={-1} className="min-w-0 select-text break-words">{ch.message}</span>
            </div>
          ))}
          <KeyValue
            className="border-t border-line"
            items={[
              c.osds && {
                label: "OSDs",
                value: (
                  <span className={osdsDown || osdsOut ? "text-warn" : undefined}>
                    {c.osds.up} up<Gap />{c.osds.in} in<Gap />{c.osds.total} total
                  </span>
                ),
              },
              {
                label: "Monitors",
                value: (
                  <span className={monsOut > 0 ? "text-warn" : undefined}>
                    {c.mons.quorum.length ? `${c.mons.quorum.join(", ")} in quorum` : "none in quorum"}
                    {monsOut > 0 ? <><Gap />{monsOut} out</> : null}
                  </span>
                ),
                wrap: true,
              },
              c.pgs && {
                label: "Placement groups",
                value: (
                  <span className={notClean ? "text-warn" : undefined}>
                    {c.pgs.clean} of {c.pgs.total} active+clean
                  </span>
                ),
              },
              ...(c.pgs && notClean ? c.pgs.states.filter((st) => st.name !== "active+clean").slice(0, 4).map((st) => ({ label: st.name, value: String(st.count), mono: true })) : []),
            ]}
          />
          {c.usage && (
            <div className="border-t border-line px-gutter py-3">
              <MeterRow
                label="Raw capacity"
                value={ratio(c.usage.used, c.usage.total)}
                detail={formatBytesPair(c.usage.used, c.usage.total)}
                detailRight={c.usage.avail !== undefined ? `${formatBytes(c.usage.avail)} free` : undefined}
              />
            </div>
          )}
        </Card>
        {pools.data && pools.data.length > 0 && (
          <Card pad="none" className="mt-3 desk:mt-0">
            {pools.data.map((p) => (
              <div key={p.name} className="px-gutter py-3">
                <div className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-15">{p.name}</span>
                  <span className="num shrink-0 text-xs text-fg-2">
                    {p.size !== undefined ? `${p.size}/${p.minSize ?? "?"} replicas` : p.type}
                    {p.pgs !== undefined ? <><Gap />{p.pgs} PGs</> : null}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center gap-3">
                  <Meter value={p.percent} label={`${p.name} usage`} />
                  <span className="num w-[120px] shrink-0 text-right text-13">
                    {formatBytes(p.used)}<Gap />{formatPercent(p.percent, 0)}
                  </span>
                </div>
              </div>
            ))}
          </Card>
        )}
      </div>
      <ReadOnlyHint>Read-only here. Manage OSDs, pools and monitors in the PVE web UI.</ReadOnlyHint>
    </Section>
  );
}

/** The Node page's Cluster tab: membership, HA and Ceph. */
export function ClusterTab() {
  const ha = useHa();
  return (
    <>
      <ClusterCard />
      <HaCard ha={ha} />
      <After ready={ha.settled}>
        <CephCard />
      </After>
    </>
  );
}

/** Whether the Node page should offer the Cluster tab. */
export function useShowClusterTab(): boolean {
  const cluster = useIsCluster();
  const may = useMayHaveCeph();
  const ceph = useCephStatus(may && !cluster);
  return cluster || !!ceph.data;
}

