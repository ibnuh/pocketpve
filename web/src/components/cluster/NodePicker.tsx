import type { NodeChoice } from "../../lib/cluster.ts";
import { isOnline } from "../../lib/cluster.ts";
import { Chip, StatusDot } from "../ui/index.ts";

/** One chip per cluster node (scrolls sideways when there are many). Renders nothing for a
 *  single node. The node behind SSH_TARGET is marked, since only it has the SSH features. */
export function NodePicker({
  nodes,
  value,
  local,
  onChange,
}: {
  nodes: readonly NodeChoice[];
  value: string | undefined;
  local: string | undefined;
  onChange: (node: string) => void;
}) {
  if (nodes.length < 2) return null;
  return (
    <div role="group" aria-label="Node" className="no-scrollbar -mt-0.5 flex gap-2 overflow-x-auto px-gutter pb-2 pt-1">
      {nodes.map((n) => {
        const online = isOnline(n);
        return (
          <Chip
            key={n.node}
            selected={n.node === value}
            onClick={() => onChange(n.node)}
            icon={<StatusDot tone={online ? "ok" : "err"} size={9} status={online ? "online" : "offline"} />}
          >
            <span className="font-mono">{n.node}</span>
            {n.node === local && <span className="sr-only"> (this node)</span>}
          </Chip>
        );
      })}
    </div>
  );
}
