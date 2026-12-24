import { memo } from "react";
import { Link } from "react-router";
import { nodeSummaries } from "../../lib/cluster.ts";
import type { NodeSummary } from "../../lib/cluster.ts";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { formatBytesPair, formatPercent, formatUptime, ratio } from "../../lib/format.ts";
import { useClusterStatus } from "../../lib/node-queries.ts";
import { useResources } from "../../lib/queries.ts";
import { Card, Gap, Meter, Section, StatusBadge, StatusDot } from "../ui/index.ts";

/**
 * Home in a cluster: one row per node with CPU, memory and guests, from the shared resources
 * poll (no request per node). The tiles above it stay those of the local node. Renders
 * nothing on a standalone node.
 */
export const NodesSection = memo(function NodesSection() {
  const nodes = useResources(nodeSummaries).data ?? [];
  // Split so a standalone node never asks for cluster/status from Home.
  return nodes.length < 2 ? null : <Nodes nodes={nodes} />;
});

function Nodes({ nodes }: { nodes: NodeSummary[] }) {
  const local = useLocalNode();
  const cluster = useClusterStatus().data?.find((x) => x.type === "cluster");
  const online = nodes.filter((n) => n.online).length;
  return (
    <Section
      title={cluster?.name ? `Cluster ${cluster.name}` : "Nodes"}
      action={
        <span className="flex items-center gap-2 text-xs text-fg-2">
          <span className="num">
            {online}/{nodes.length} online
          </span>
          {cluster && <StatusBadge tone={cluster.quorate ? "ok" : "err"} label={cluster.quorate ? "quorate" : "no quorum"} />}
        </span>
      }
    >
      <Card pad="none">
        {nodes.map((n) => {
          const mem = ratio(n.mem, n.maxmem);
          return (
            <Link
              key={n.node}
              to={n.node === local ? "/node" : `/node?node=${encodeURIComponent(n.node)}`}
              className="pressable block px-gutter py-3"
              aria-label={`${n.node}, ${n.online ? "online" : "offline"}`}
            >
              <span className="flex items-center gap-2">
                <StatusDot tone={n.online ? "ok" : "err"} status={n.online ? "online" : "offline"} />
                <span className="min-w-0 flex-1 truncate font-mono text-15 font-medium">{n.node}</span>
                <span className="num shrink-0 text-xs text-fg-2">
                  {n.online ? (
                    <>
                      {n.guests.running}/{n.guests.total} guests<Gap />up {formatUptime(n.uptime, true)}
                    </>
                  ) : (
                    "offline"
                  )}
                </span>
              </span>
              {n.online && (
                <span className="mt-2 grid grid-cols-2 gap-4">
                  <span className="flex items-center gap-2">
                    <span className="w-8 shrink-0 text-2xs text-fg-3">CPU</span>
                    <Meter value={n.cpu} label={`${n.node} CPU`} warnAt={0.8} critAt={0.95} />
                    <span className="num w-10 shrink-0 text-right text-xs">{formatPercent(n.cpu, 0)}</span>
                  </span>
                  <span className="flex items-center gap-2" title={formatBytesPair(n.mem, n.maxmem)}>
                    <span className="w-8 shrink-0 text-2xs text-fg-3">Mem</span>
                    <Meter value={mem} label={`${n.node} memory`} warnAt={0.85} critAt={0.95} />
                    <span className="num w-10 shrink-0 text-right text-xs">{formatPercent(mem, 0)}</span>
                  </span>
                </span>
              )}
            </Link>
          );
        })}
      </Card>
    </Section>
  );
}
