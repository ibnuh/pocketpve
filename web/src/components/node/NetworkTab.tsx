import { cx } from "../../lib/cx.ts";
import { useNow } from "../../lib/hooks.ts";
import { formatDateTime } from "../../lib/format.ts";
import {
  certCommonName,
  certTone,
  daysUntil,
  groupIfaces,
  useCertificates,
  useDns,
  useNetwork,
  useNetworkChanges,
  useNodeTime,
} from "../../lib/node-queries.ts";
import type { NetIface } from "../../lib/node-queries.ts";
import type { PveChanges } from "../../lib/api.ts";
import { EDITABLE_TYPES, useNetworkLocks, type NetLocks } from "../../lib/network.ts";
import { Plus } from "lucide-react";
import { useState } from "react";
import { Notice } from "../guest/shared.tsx";
import { After, Button, Card, EmptyState, ErrorState, Gap, KeyValue, Section, SkeletonKeyValue, SkeletonRows, StatusBadge, StatusDot } from "../ui/index.ts";
import { useSettled } from "./layout-memory.ts";
import { ApplyStatus, DiffView, IfaceSheet, NewBridgeSheet, PendingActions } from "./NetworkEdit.tsx";

function Line({ label, value, mono = true }: { label: string; value: string | undefined; mono?: boolean }) {
  if (!value) return null;
  return (
    <>
      <dt className="text-fg-2">{label}</dt>
      <dd className={mono ? "num min-w-0 text-right font-mono [overflow-wrap:anywhere]" : "min-w-0 text-right [overflow-wrap:anywhere]"}>{value}</dd>
    </>
  );
}

function Property({ children }: { children: string }) {
  return <span className="inline-flex h-6 items-center rounded-chip bg-surface-3 px-2 text-xs font-medium text-fg-2">{children}</span>;
}

function Iface({ i, mgmt, onEdit }: { i: NetIface; mgmt: boolean; onEdit?: (() => void) | undefined }) {
  const v4 = i.cidr ?? (i.address ? `${i.address}${i.netmask ? `/${i.netmask}` : ""}` : undefined);
  const v6 = i.cidr6 ?? i.address6;
  const pending = i.pending && Object.keys(i.pending).length > 0;
  const detail = v4 || v6 || i.gateway || i.gateway6 || i.bridge_ports || i.slaves || i["vlan-raw-device"] || i.comments || i.altnames?.length || i.mtu;
  const Row = onEdit ? "button" : "div";
  return (
    <Row
      {...(onEdit ? { type: "button" as const, onClick: onEdit, "aria-label": `Edit ${i.iface}` } : {})}
      className={onEdit ? "pressable block w-full px-gutter py-3 text-left" : "px-gutter py-3"}
    >
      <div className="flex items-center gap-2">
        <StatusDot tone={i.active ? "ok" : "off"} status={i.active ? "active" : "inactive"} />
        <span className="min-w-0 truncate font-mono text-15 font-medium">{i.iface}</span>
        {!i.active && <span className="ml-auto shrink-0 text-xs text-fg-2">inactive</span>}
      </div>
      {/* Their own line, so they never squeeze the name. Properties, not states: neutral. */}
      {(mgmt || pending || i.bridge_vlan_aware === 1) && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 pl-5">
          {pending && <StatusBadge tone="warn" label="pending change" />}
          {mgmt && <Property>management</Property>}
          {i.bridge_vlan_aware === 1 && <Property>VLAN aware</Property>}
        </div>
      )}
      {detail ? (
        <dl tabIndex={onEdit ? undefined : -1} className={cx("mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 pl-5 text-13", !onEdit && "select-text")}>
          <Line label="Address" value={v4} />
          <Line label="Gateway" value={i.gateway} />
          <Line label="IPv6" value={v6} />
          <Line label="Gateway v6" value={i.gateway6} />
          <Line label="Ports" value={i.bridge_ports} />
          <Line label="VLAN IDs" value={i.bridge_vids} />
          <Line label="Members" value={i.slaves} />
          <Line label="Bond mode" value={i.bond_mode} />
          <Line label="Parent" value={i["vlan-raw-device"]} />
          <Line label="VLAN" value={i["vlan-id"] !== undefined ? String(i["vlan-id"]) : undefined} />
          <Line label="MTU" value={i.mtu !== undefined ? String(i.mtu) : undefined} />
          <Line label="Also known as" value={i.altnames?.join(", ")} />
          <Line label="Comment" value={i.comments?.trim()} mono={false} />
        </dl>
      ) : (
        <p className="mt-1 pl-5 text-xs text-fg-3">
          {i.method === "manual" ? "No address (manual)" : "No address"}
          {i.exists === 0 ? <><Gap />device not present</> : null}
        </p>
      )}
    </Row>
  );
}

function Certificates({ node }: { node: string }) {
  const certs = useCertificates(node);
  const now = useNow(60_000);
  if (certs.isPending)
    return (
      <Section title="Certificates">
        <Card pad="none">
          <SkeletonRows count={2} />
        </Card>
      </Section>
    );
  if (!certs.data?.length) return null;
  return (
    <Section title="Certificates">
      <Card pad="none">
        {certs.data.map((c) => {
          const days = daysUntil(c.notafter, now);
          const tone = certTone(days);
          const san = (c.san ?? []).filter((s) => !/^(127\.0\.0\.1|localhost|0000:|::1)/.test(s));
          return (
            <div key={c.filename ?? c.fingerprint} className="px-gutter py-3">
              <div className="flex items-center gap-2">
                <span className="min-w-0 truncate font-mono text-15 font-medium">{c.filename ?? "certificate"}</span>
                <StatusBadge
                  className="ml-auto shrink-0"
                  tone={tone}
                  label={days === undefined ? "unknown" : days < 0 ? "expired" : days < 60 ? `${days} days left` : days < 730 ? `${Math.round(days / 30)} months left` : `${Math.round(days / 365)} years left`}
                />
              </div>
              <dl tabIndex={-1} className="mt-2 grid select-text grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-13">
                <Line label="Subject" value={certCommonName(c.subject) ?? c.subject} mono={false} />
                <Line label="Expires" value={c.notafter ? formatDateTime(c.notafter) : undefined} mono={false} />
                <Line label="Names" value={san.length ? san.join(", ") : undefined} />
                <Line label="Key" value={c["public-key-type"] ? `${c["public-key-type"].replace("Encryption", "").toUpperCase()} ${c["public-key-bits"] ?? ""}`.trim() : undefined} mono={false} />
              </dl>
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

/** The diff between /etc/network/interfaces and the staged interfaces.new, with Apply and Revert. */
function PendingChanges({ node, changes, locks }: { node: string; changes: PveChanges; locks: NetLocks | undefined }) {
  return (
    <Section title="Pending changes">
      <Notice tone="warn" className="mb-3">
        The network configuration has changes that are not active yet. They take effect when they
        are applied (here or in the Proxmox web interface) or at the next reboot; Revert discards them.
      </Notice>
      <DiffView diff={changes.diff} label="Pending changes to /etc/network/interfaces" />
      {changes.truncated && <p className="mt-1.5 px-1 text-xs text-fg-3">Shortened: the full diff is longer than 6 KiB.</p>}
      <PendingActions node={node} changes={changes} locks={locks} />
    </Section>
  );
}

/** PVE's `localtime` is an epoch shifted by the node's UTC offset: print it as UTC. */
function nodeClock(localtime: number | undefined): string | undefined {
  if (!localtime) return undefined;
  return new Date(localtime * 1000).toLocaleString(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function NetworkTab({ node }: { node: string }) {
  const net = useNetwork(node);
  const changes = useNetworkChanges(node).data;
  const dns = useDns(node);
  const time = useNodeTime(node);
  const locks = useNetworkLocks(node, net.data);
  // The management badge comes from another answer (cluster/status), in front of the others:
  // the rows wait for it, briefly.
  const badges = useSettled(!net.data || !!locks, 500);
  const groups = net.data && badges ? groupIfaces(net.data) : undefined;
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const editIface = net.data?.find((i) => i.iface === editing) ?? null;
  const drift = time.data?.time !== undefined && time.dataUpdatedAt ? Math.round(time.data.time - time.dataUpdatedAt / 1000) : undefined;

  return (
    <>
      <ApplyStatus node={node} />
      {changes && <PendingChanges node={node} changes={changes} locks={locks} />}
      <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
        <div>
          {!groups ? (
            net.isError ? (
              <ErrorState error={net.error} onRetry={() => void net.refetch()} retrying={net.isFetching} />
            ) : (
              <Section title="Interfaces">
                <Card pad="none">
                  <SkeletonRows count={4} />
                </Card>
              </Section>
            )
          ) : groups.length === 0 ? (
            <EmptyState title="No interfaces reported" />
          ) : (
            groups.map((g) => (
              <Section key={g.key} title={g.label} action={<span className="num text-xs text-fg-3">{g.items.length}</span>}>
                <Card pad="none">
                  {g.items.map((i) => (
                    <Iface
                      key={i.iface}
                      i={i}
                      mgmt={!!locks?.mgmt.includes(i.iface)}
                      onEdit={EDITABLE_TYPES.has(i.type ?? "") ? () => setEditing(i.iface) : undefined}
                    />
                  ))}
                </Card>
              </Section>
            ))
          )}
          {net.data && groups && (
            <>
              <Button variant="secondary" full icon={<Plus size={18} />} onClick={() => setCreating(true)} className="mb-6">
                New bridge
              </Button>
              <IfaceSheet node={node} iface={editIface} ifaces={net.data} locks={locks} onClose={() => setEditing(null)} />
              <NewBridgeSheet node={node} open={creating} onClose={() => setCreating(false)} ifaces={net.data} locks={locks} />
            </>
          )}
        </div>
        <After ready={!!groups || net.isError} className="desk:visible">
          {!dns.isError && (
            <Section title="DNS">
              <Card pad="none">
                {!dns.data ? (
                  <SkeletonKeyValue count={3} />
                ) : (
                  <KeyValue
                    items={[
                      { label: "Search domain", value: dns.data.search, mono: true, wrap: true },
                      { label: "Server 1", value: dns.data.dns1, mono: true, wrap: true },
                      !!dns.data.dns2 && { label: "Server 2", value: dns.data.dns2, mono: true, wrap: true },
                      !!dns.data.dns3 && { label: "Server 3", value: dns.data.dns3, mono: true, wrap: true },
                    ]}
                  />
                )}
              </Card>
            </Section>
          )}

          {!time.isError && (
            <Section title="Time">
              <Card pad="none">
                {!time.data ? (
                  <SkeletonKeyValue count={3} />
                ) : (
                  <KeyValue
                    items={[
                      { label: "Time zone", value: time.data.timezone },
                      { label: "Node clock", value: nodeClock(time.data.localtime), wrap: true },
                      drift !== undefined && {
                        label: "Against this device",
                        value: Math.abs(drift) <= 2 ? "in sync" : `${Math.abs(drift)} s ${drift > 0 ? "ahead" : "behind"}`,
                      },
                    ]}
                  />
                )}
              </Card>
            </Section>
          )}

          <Certificates node={node} />
        </After>
      </div>
    </>
  );
}
