import { Fragment, useEffect, useMemo, useState } from "react";
import { ClusterTab, useShowClusterTab } from "../components/cluster/ClusterTab.tsx";
import { NodePicker } from "../components/cluster/NodePicker.tsx";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { DisksTab } from "../components/node/DisksTab.tsx";
import { FirewallTab } from "../components/node/FirewallTab.tsx";
import { LogsTab } from "../components/node/LogsTab.tsx";
import { MetricsTab } from "../components/node/MetricsTab.tsx";
import { NodeHeaderActions } from "../components/node/NodePower.tsx";
import { NetworkTab } from "../components/node/NetworkTab.tsx";
import { OverviewTab } from "../components/node/OverviewTab.tsx";
import { ServicesTab } from "../components/node/ServicesTab.tsx";
import { useSettled } from "../components/node/layout-memory.ts";
import { UpdatesTab } from "../components/node/UpdatesTab.tsx";
import { useUrlParam } from "../components/node/url.ts";
import { readNow } from "../lib/ahead.ts";
import type { PageReads, Reads } from "../lib/ahead.ts";
import { firewallReads } from "../lib/firewall-queries.ts";
import { nodeReads, useAptUpdates } from "../lib/node-queries.ts";
import { useSelectedNode } from "../lib/cluster-queries.ts";
import { useDesk } from "../lib/media.ts";
import { SLOW_POLL_MS, currentSession, nodeHeadline, selectedNodeName, useNodeStatus, useResources } from "../lib/queries.ts";
import { After, Card, ErrorState, Gap, Page, Skeleton, SkeletonRows, StatusDot, Tabs } from "../components/ui/index.ts";
import type { TabItem } from "../components/ui/index.ts";

const TABS = ["overview", "metrics", "services", "disks", "network", "firewall", "updates", "logs", "cluster"] as const;
type Tab = (typeof TABS)[number];
const LABEL: Record<Tab, string> = {
  overview: "Overview",
  metrics: "Metrics",
  services: "Services",
  disks: "Disks",
  network: "Network",
  firewall: "Firewall",
  updates: "Updates",
  logs: "Logs",
  cluster: "Cluster",
};
/** Query parameters that belong to one tab and must not leak into the next. */
const TAB_PARAMS = ["tf", "q", "service", "wrap", "follow"];

const tabReads = (node: string, tab: string): Reads =>
  tab === "firewall" ? firewallReads({ kind: "node", node }) : nodeReads(node, tab, !!currentSession()?.features.sensors);

export const reads: PageReads = ({ search }) => {
  const node = search.get("node") || selectedNodeName();
  return node ? tabReads(node, search.get("tab") ?? "overview") : [];
};

/** Only while no node is known yet: the shared resources poll's loading/error state. */
function NoNodeYet() {
  const resources = useResources();
  return resources.isError ? (
    <ErrorState error={resources.error} onRetry={() => void resources.refetch()} retrying={resources.isFetching} />
  ) : (
    <div className="grid grid-cols-1 items-start gap-5 desk:grid-cols-2 desk:gap-6">
      <div className="space-y-5">
        <div>
          <Skeleton className="mb-2 ml-1 h-3 w-12" />
          <Card pad="none">
            <div className="space-y-5 p-4">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          </Card>
        </div>
      </div>
      <div className="space-y-5">
        <div>
          <Skeleton className="mb-2 ml-1 h-3 w-16" />
          <Card pad="none">
            <SkeletonRows count={5} />
          </Card>
        </div>
        <div>
          <Skeleton className="mb-2 ml-1 h-3 w-14" />
          <Card>
            <Skeleton className="h-touch w-full rounded-control" />
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Skeleton className="h-touch w-full rounded-control" />
              <Skeleton className="h-touch w-full rounded-control" />
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

export default function NodePage() {
  // Which node: `?node=` in a cluster (kept across tabs), else the node PVE_URL points at.
  const [nodeParam, setNodeParam] = useUrlParam<string>("node", "");
  const { node, local, isLocal, nodes } = useSelectedNode(nodeParam || undefined);
  const showCluster = useShowClusterTab();
  // The header text only: CPU/memory samples in the same answer do not re-render the page.
  // Uptime moves slowly, so poll at SLOW_POLL_MS; OverviewTab keeps its own live poll.
  const status = useNodeStatus(node, nodeHeadline, { interval: SLOW_POLL_MS });
  const updates = useAptUpdates(node);
  const [tab, setTabParam] = useUrlParam<Tab>("tab", "overview", TABS);
  // Tab-specific controls (the log filter) render into the sticky toolbar through this.
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const s = status.data;
  const desk = useDesk();

  const setTab = (next: Tab) => {
    if (next === tab) return;
    setTabParam(next, { drop: TAB_PARAMS });
    window.scrollTo(0, 0);
  };

  // The tab strip scrolls sideways: keep the active tab in view (deep links, back).
  useEffect(() => {
    document.querySelector('[role="tablist"] [aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
    // The Updates count arrives later and widens the strip: run again when it does.
  }, [tab, updates.data?.length]);

  const pickNode = (next: string) => {
    if (next === node) return;
    setNodeParam(next === local ? "" : next, { drop: TAB_PARAMS });
    window.scrollTo(0, 0);
  };
  // Whether there is a node picker and a Cluster tab comes with the resources poll, usually in
  // before the page is (lib/early.ts). Until then nothing under the header is drawn, or the
  // picker would push it all down.
  const resourcesFailed = useResources(undefined, { notifyOnChangeProps: ["isError"] }).isError;
  const known = useSettled(nodes.length > 0 || resourcesFailed, 1500);
  const shownTab: Tab = tab === "cluster" && known && !showCluster ? "overview" : tab;
  const nodeRow = nodes.find((n) => n.node === node);
  const offline = !!nodeRow && nodeRow.status !== "online";

  const items: TabItem<Tab>[] = TABS.filter((v) => v !== "cluster" || showCluster).map((value) => {
    const item: TabItem<Tab> = { value, label: LABEL[value] };
    if (value === "updates" && updates.data?.length) item.count = updates.data.length;
    return item;
  });

  // The header re-renders when its text changes; the tab body only when what it shows
  // changes (each tab subscribes to its own queries).
  const tabBody = useMemo(
    () =>
      !node ? null : shownTab === "cluster" ? (
        <ClusterTab />
      ) : (
        // Keyed by node: switching nodes starts every tab afresh (selected service, filters).
        <Fragment key={node}>
          {tab === "metrics" ? (
            <MetricsTab node={node} />
          ) : tab === "services" ? (
            <ServicesTab node={node} />
          ) : tab === "disks" ? (
            <DisksTab node={node} />
          ) : tab === "network" ? (
            <NetworkTab node={node} />
          ) : tab === "firewall" ? (
            <FirewallTab node={node} />
          ) : tab === "updates" ? (
            <UpdatesTab node={node} />
          ) : tab === "logs" ? (
            <LogsTab node={node} slot={slot} />
          ) : (
            <OverviewTab node={node} />
          )}
        </Fragment>
      ),
    [shownTab, node, tab, slot],
  );

  return (
    <Page
      wide={shownTab === "metrics" || shownTab === "logs"}
      desk
      // Keyed by node: a menu or confirm left open is never carried to another one.
      actions={desk && node ? <NodeHeaderActions key={node} node={node} isLocal={!local || node === local} /> : undefined}
      title={
        <span className="flex items-center gap-2">
          <StatusDot tone={offline ? "err" : s ? "ok" : status.isError ? "err" : "off"} status={offline ? "offline" : s ? "online" : "unknown"} />
          <span className="truncate">{node ?? "Node"}</span>
        </span>
      }
      subtitle={
        offline ? (
          "Node offline"
        ) : s ? (
          <span className="num">
            PVE {s.version}<Gap />up {s.uptime}
            {nodes.length > 1 && isLocal ? <><Gap />this node</> : null}
          </span>
        ) : status.isError ? (
          "Not reachable"
        ) : (
          "Connecting…"
        )
      }
      // The toolbar grows when the node picker comes, and on Logs (its filter), whose body is another
      // tab's content: a new element. The body is not remounted for the picker, it would load twice.
      bodyHidden={!known && !!node}
      bodyKey={shownTab === "logs" ? "logs" : "tab"}
      toolbar={
        <After ready={known}>
          <NodePicker nodes={nodes} value={node} local={local} onChange={pickNode} />
          <Tabs label="Node sections" items={items} value={shownTab} onChange={setTab} onPress={(t) => node && readNow(tabReads(node, t))} />
          <div ref={setSlot} />
        </After>
      }
    >
      {!node ? <NoNodeYet /> : tabBody}
      <DockSpacer />
    </Page>
  );
}
