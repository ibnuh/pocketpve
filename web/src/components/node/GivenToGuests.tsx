import { useMemo } from "react";
import { formatOf, formatVcpus, guestPromises, times } from "../../lib/capacity.ts";
import { formatBytes } from "../../lib/format.ts";
import { isNode } from "../../lib/pve-types.ts";
import type { NodeResource } from "../../lib/pve-types.ts";
import { useGuests, useResources } from "../../lib/queries.ts";
import { Card, KeyValue, Meta, Section, Skeleton, SkeletonKeyValue } from "../ui/index.ts";

const FOOT = "border-t border-line px-gutter py-2.5 text-13 leading-snug text-fg-2";

/** What the node's guests have been given, against what it has. All from the shared poll. */
export function GivenToGuests({ node }: { node: string }) {
  const guests = useGuests().data;
  const resources = useResources((d) => d.find((r): r is NodeResource => isNode(r) && r.node === node) ?? null);
  const row = resources.data;
  const threads = row?.maxcpu;
  const p = useMemo(() => (guests && threads ? guestPromises(guests, node, threads) : undefined), [guests, node, threads]);

  // Without the node's own size, or a guest to speak of, there is nothing to compare.
  if (resources.data === undefined ? resources.isError : !row?.maxmem || !threads || row.status === "offline" || !p?.guests) return null;
  return (
    <Section title="Given to running guests">
      <Card pad="none">
        {!p || !row?.maxmem || !threads ? (
          <>
            <SkeletonKeyValue count={2} />
            <div className={FOOT}>
              <Skeleton className="inline-block h-3 w-56 align-middle" />
            </div>
          </>
        ) : (
          <>
            <KeyValue
              items={[
                { label: "Memory", value: formatOf(p.running.mem, row.maxmem), wrap: true },
                { label: "vCPUs", value: `${formatVcpus(p.running.vcpus)} on ${threads} threads (${times(p.running.vcpus, threads)})`, wrap: true },
              ]}
            />
            <div className={FOOT}>
              <p className="num">
                <Meta items={["With every guest started", formatBytes(p.all.mem), `${formatVcpus(p.all.vcpus)} vCPUs`]} />
              </p>
              {p.allThreadCts > 0 && (
                <p className="num">
                  vCPUs leave out {p.allThreadCts} {p.allThreadCts === 1 ? "CT that may" : "CTs that may"} use every thread
                </p>
              )}
              {p.unknown > 0 && (
                <p className="num">
                  {p.unknown} {p.unknown === 1 ? "guest has" : "guests have"} figures missing from these sums
                </p>
              )}
            </div>
          </>
        )}
      </Card>
    </Section>
  );
}
