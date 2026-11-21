import { haSid, haTone, rulesFor } from "../../lib/cluster.ts";
import { useHaResources, useHaRules, useHaStatus, useIsCluster } from "../../lib/cluster-queries.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { Card, KeyValue, Section, StatusBadge } from "../ui/index.ts";

/**
 * The guest's place in HA: its state (started, stopped, ignored...), the requested state, the
 * group (PVE 8) or the rules (PVE 9) that name it. Only for HA-managed guests in a cluster
 * (`hastate` on the resources row); read-only, HA is changed in the PVE web UI.
 */
export function GuestHa({ g }: { g: GuestResource }) {
  const cluster = useIsCluster();
  const managed = cluster && !!g.hastate;
  const resources = useHaResources(managed);
  const status = useHaStatus(managed);
  const rules = useHaRules(managed);
  if (!managed) return null;
  const sid = haSid(g);
  const res = resources.data?.find((r) => r.sid === sid);
  const live = status.data?.services.find((s) => s.sid === sid);
  const state = live?.state || g.hastate || "unknown";
  const mine = rulesFor(sid, res?.group, rules.data ?? []);
  return (
    <Section title="High availability">
      <Card pad="none">
        <KeyValue
          items={[
            { label: "HA state", value: <StatusBadge tone={haTone(state)} label={state} /> },
            !!res && res.state !== state && { label: "Requested", value: res.state },
            !!live?.crm && live.crm !== state && { label: "Manager sees", value: live.crm },
            !!res?.group && { label: "Group", value: res.group, mono: true },
            ...mine
              .filter((r) => r.kind !== "group")
              .map((r) => ({
                label: `Rule ${r.id}`,
                value: `${r.kind === "node-affinity" ? `${r.strict ? "only on" : "prefers"} ${r.nodes.join(", ")}` : `${r.affinity === "negative" ? "apart from" : "together with"} ${r.resources.filter((x) => x !== sid).join(", ")}`}${r.disabled ? " (disabled)" : ""}`,
                mono: true,
                wrap: true,
              })),
            res?.maxRestart !== undefined && { label: "Restart tries", value: `${res.maxRestart} restart, ${res.maxRelocate ?? 1} relocate` },
          ]}
        />
      </Card>
      <p className="mt-2 px-1 text-xs leading-snug text-fg-3">
        Managed by HA: start, stop and migrate requests go through the HA manager. Change HA settings in the PVE web UI.
      </p>
    </Section>
  );
}
