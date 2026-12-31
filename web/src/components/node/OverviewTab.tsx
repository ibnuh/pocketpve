import { CalendarClock, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { pve, pvePath } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { useDesk } from "../../lib/media.ts";
import {
  DASH,
  formatBytes,
  formatBytesPair,
  formatDateTime,
  formatPercent,
  formatUptime,
  ratio,
  shortPveVersion,
} from "../../lib/format.ts";
import {
  backupSelection,
  neverPrunes,
  pruneSummary,
  useBackupJobs,
  useNodeConfig,
  useSubscription,
} from "../../lib/node-queries.ts";
import type { NodeStatusFull } from "../../lib/node-queries.ts";
import { isNode } from "../../lib/pve-types.ts";
import type { NodeResource } from "../../lib/pve-types.ts";
import { mutationBlock, useNodeStatus, useResources, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { NotesSheet } from "../guest/EditSheets.tsx";
import { PowerSection } from "./NodePower.tsx";
import { GivenToGuests } from "./GivenToGuests.tsx";
import { AttentionAbove } from "./Attention.tsx";
import { Temperatures } from "./Temperatures.tsx";
import { RemoteNodeNote } from "../cluster/RemoteNodeNote.tsx";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { SectionButton } from "../guest/shared.tsx";
import {
  After,
  Card,
  ErrorState,
  KeyValue,
  Markdown,
  Meta,
  MeterRow,
  Section,
  Skeleton,
  SkeletonKeyValue,
  SkeletonMeters,
  SkeletonRows,
  StatusBadge,
} from "../ui/index.ts";

// ---------------------------------------------------------------------------------------
// Live meters
// ---------------------------------------------------------------------------------------

function Live({ node }: { node: string }) {
  const status = useNodeStatus(node);
  // nodes/{node}/status reports cpu 0 until pvestatd has two samples.
  const nodeCpu = useResources((d) => d.find((r): r is NodeResource => isNode(r) && r.node === node)?.cpu).data;
  const s = status.data as NodeStatusFull | undefined;

  if (!s) {
    return (
      <Section title="Live">
        <Card pad="none">
          {status.isError ? (
            <ErrorState error={status.error} onRetry={() => void status.refetch()} retrying={status.isFetching} />
          ) : (
            <>
              <SkeletonMeters count={4} />
              {/* The load average. */}
              <div className="flex h-[62px] items-center justify-center border-t border-line">
                <Skeleton className="h-4 w-40" />
              </div>
            </>
          )}
        </Card>
      </Section>
    );
  }

  const cpu = s.cpu || nodeCpu || s.cpu;
  const cpus = s.cpuinfo?.cpus;
  const load = (s.loadavg ?? []).map((l) => Number(l));
  const loadText = (i: number) => (Number.isFinite(load[i]) ? (load[i] as number).toFixed(2) : DASH);
  const load1 = load[0];
  const loadHigh = cpus && load1 !== undefined && Number.isFinite(load1) && load1 / cpus >= 0.8;
  const row = "px-gutter py-3";

  return (
    <Section title="Live">
      <Card pad="none">
        <div className={row}>
          <MeterRow
            label="CPU"
            hint={cpus ? `${cpus} threads` : undefined}
            value={cpu}
            warnAt={0.8}
            critAt={0.95}
            detail={
              <span className={s.wait !== undefined && s.wait >= 0.3 ? "text-err" : s.wait !== undefined && s.wait >= 0.1 ? "text-warn" : undefined}>
                IO wait {formatPercent(s.wait)}
              </span>
            }
            detailRight={s.cpuinfo?.mhz ? `${(Number(s.cpuinfo.mhz) / 1000).toFixed(2)} GHz` : undefined}
          />
        </div>
        <div className={row}>
          <MeterRow
            label="Memory"
            value={ratio(s.memory?.used, s.memory?.total)}
            warnAt={0.85}
            critAt={0.95}
            detail={formatBytesPair(s.memory?.used, s.memory?.total)}
            detailRight={s.memory?.available !== undefined ? `${formatBytes(s.memory.available)} available` : undefined}
          />
        </div>
        <div className={row}>
          {s.swap?.total ? (
            <MeterRow
              label="Swap"
              value={ratio(s.swap.used, s.swap.total)}
              warnAt={0.5}
              critAt={0.9}
              detail={formatBytesPair(s.swap.used, s.swap.total)}
              detailRight={`${formatBytes(s.swap.free)} free`}
            />
          ) : (
            <div className="flex justify-between text-15">
              <span className="font-medium">Swap</span>
              <span className="text-fg-2">none</span>
            </div>
          )}
        </div>
        <div className={row}>
          <MeterRow
            label="Root filesystem"
            hint="/"
            value={ratio(s.rootfs?.used, s.rootfs?.total)}
            detail={formatBytesPair(s.rootfs?.used, s.rootfs?.total)}
            detailRight={`${formatBytes(s.rootfs?.avail ?? s.rootfs?.free)} free`}
          />
        </div>
        <div className={cx("grid divide-x divide-line", s.ksm?.shared ? "grid-cols-[3fr_2fr]" : "grid-cols-1")}>
          <Mini label="Load average 1 · 5 · 15 min" value={<Meta items={[loadText(0), loadText(1), loadText(2)]} />} warn={!!loadHigh} />
          {/* Nothing shared (the usual case): not worth a cell. */}
          {!!s.ksm?.shared && <Mini label="KSM shared" value={formatBytes(s.ksm.shared)} />}
        </div>
      </Card>
    </Section>
  );
}

function Mini({ label, value, warn }: { label: string; value: ReactNode; warn?: boolean }) {
  return (
    <div className="min-w-0 px-2 py-3 text-center">
      <div className={cx("num truncate text-15 font-semibold", warn && "text-warn")}>
        {warn && <TriangleAlert size={13} className="mr-1 inline align-[-1px]" aria-label="warning" />}
        {value}
      </div>
      <div className="mt-0.5 truncate text-2xs text-fg-2">{label}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// System, backups, subscription
// ---------------------------------------------------------------------------------------

function System({ node }: { node: string }) {
  const status = useNodeStatus(node);
  const s = status.data;
  const boot = s?.["boot-info"];
  // Live, above, already says why and offers to retry: no skeleton that never fills.
  if (!s && status.isError) return null;
  return (
    <Section title="System">
      <Card pad="none">
        {!s ? (
          <SkeletonKeyValue count={7} />
        ) : (
          <KeyValue
            items={[
              { label: "Node", value: node, mono: true },
              { label: "Uptime", value: formatUptime(s.uptime) },
              { label: "Proxmox VE", value: s.pveversion ? `${shortPveVersion(s.pveversion)}` : undefined, mono: true },
              { label: "Kernel", value: s["current-kernel"]?.release ?? s.kversion, mono: true, wrap: true },
              boot && {
                label: "Boot mode",
                value: `${boot.mode === "efi" ? "UEFI" : boot.mode === "legacy-bios" ? "Legacy BIOS" : (boot.mode ?? DASH)}${
                  boot.mode === "efi" ? (boot.secureboot ? " · Secure Boot on" : " · Secure Boot off") : ""
                }`,
              },
              { label: "CPU", value: s.cpuinfo?.model?.replace(/\((R|TM)\)/gi, ""), wrap: true },
              {
                label: "Topology",
                value: s.cpuinfo
                  ? `${s.cpuinfo.sockets ?? "?"} ${s.cpuinfo.sockets === 1 ? "socket" : "sockets"} · ${s.cpuinfo.cores ?? "?"} cores · ${s.cpuinfo.cpus ?? "?"} threads`
                  : undefined,
              },
            ]}
          />
        )}
      </Card>
    </Section>
  );
}

function BackupJobs() {
  const jobs = useBackupJobs();
  const list = jobs.data;
  return (
    <Section title="Backup jobs" to="/backups?tab=jobs" toLabel="Manage">
      <Card pad="none" tone={list && list.length === 0 ? "warn" : "default"}>
        {!list ? (
          jobs.isError ? (
            <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} retrying={jobs.isFetching} />
          ) : (
            <SkeletonRows count={1} />
          )
        ) : list.length === 0 ? (
          <div className="flex items-start gap-3 px-gutter py-3.5 text-warn">
            <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden />
            <p className="text-sm leading-snug">No backup job is configured. Guests are only backed up when you do it by hand.</p>
          </div>
        ) : (
          list.map((j) => {
            const keep = neverPrunes(j) ? undefined : pruneSummary(j["prune-backups"]);
            const on = j.enabled !== 0;
            return (
              <div key={j.id} className="px-gutter py-3">
                <div className="flex items-center gap-2">
                  <CalendarClock size={16} className="shrink-0 text-fg-2" aria-hidden />
                  <span className="min-w-0 truncate text-15 font-medium">{backupSelection(j)}</span>
                  <StatusBadge className="ml-auto shrink-0" tone={on ? "ok" : "off"} label={on ? "enabled" : "disabled"} />
                </div>
                <dl className="num mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-13">
                  <dt className="text-fg-2">Schedule</dt>
                  <dd tabIndex={-1} className="min-w-0 select-text break-words text-right font-mono">{j.schedule ?? DASH}</dd>
                  <dt className="text-fg-2">Next run</dt>
                  <dd className="text-right">{on ? formatDateTime(j["next-run"]) : "never (disabled)"}</dd>
                  <dt className="text-fg-2">Storage</dt>
                  <dd className="min-w-0 break-words text-right">
                    {j.storage ? (
                      <Link to={`/storage/${encodeURIComponent(j.storage)}`} className="tap-area font-medium text-accent">
                        {j.storage}
                      </Link>
                    ) : (
                      DASH
                    )}
                  </dd>
                  <dt className="text-fg-2">Mode</dt>
                  <dd className="text-right">{[j.mode, j.compress].filter(Boolean).join(" · ") || DASH}</dd>
                  {keep && (
                    <>
                      <dt className="text-fg-2">Keeps</dt>
                      <dd className="text-right">{keep}</dd>
                    </>
                  )}
                  {neverPrunes(j) && (
                    <>
                      <dt className="text-fg-2">Pruning</dt>
                      <dd className="text-right">never</dd>
                    </>
                  )}
                </dl>
                {j.comment && <p tabIndex={-1} className="mt-2 select-text break-words text-xs text-fg-3">{j.comment}</p>}
              </div>
            );
          })
        )}
      </Card>
    </Section>
  );
}

/** What follows the backup jobs, whose number is not known, and the subscription card. */
function AfterJobs({ node, children }: { node: string; children: ReactNode }) {
  const jobs = useBackupJobs();
  const sub = useSubscription(node);
  return <After ready={!jobs.isPending && !sub.isPending}>{children}</After>;
}

function SubscriptionCard({ node }: { node: string }) {
  const sub = useSubscription(node);
  const d = sub.data;
  if (!d) return null;
  const active = (d.status ?? "").toLowerCase() === "active";
  return (
    <Section title="Subscription">
      <Card pad="none">
        <KeyValue
          items={[
            {
              label: "Status",
              value: <StatusBadge tone={active ? "ok" : "off"} label={active ? "active" : d.status === "notfound" ? "none" : (d.status ?? "unknown")} />,
            },
            !!d.productname && { label: "Product", value: d.productname, wrap: true },
            !!d.nextduedate && { label: "Next due", value: d.nextduedate },
            !active && !!d.message && { label: "Note", value: d.message, wrap: true },
          ]}
        />
      </Card>
    </Section>
  );
}

function NodeNotes({ node }: { node: string }) {
  const me = useSession();
  const q = useNodeConfig(node);
  const [edit, setEdit] = useState(false);
  const notes = q.data?.description?.replace(/\s+$/, "") ?? "";
  const block = mutationBlock(me);
  return (
    <Section title="Notes" action={q.data ? <SectionButton onClick={() => setEdit(true)}>{notes ? "Edit" : "Add"}</SectionButton> : undefined}>
      {!q.data ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <Skeleton className="h-[54px] w-full rounded-card" />
        )
      ) : (
        <Card>
          {notes ? <Markdown text={notes} collapsedHeight={240} /> : <p className="text-sm text-fg-2">No notes for this node.</p>}
        </Card>
      )}
      <NotesSheet
        open={edit}
        onClose={() => setEdit(false)}
        subtitle={`Node ${node}`}
        block={block}
        value={notes}
        onSave={(text) =>
          runTask(`Notes of ${node} saved`, () => pve.put(pvePath("nodes", node, "config"), text ? { description: text } : { delete: "description" }), {
            rethrow: true,
          })
        }
      />
    </Section>
  );
}

export function OverviewTab({ node }: { node: string }) {
  const me = useSession();
  const local = useLocalNode();
  // Before /me and cluster/status say which node is local, assume the one being shown is.
  const isLocal = !local || node === local;
  const desk = useDesk();
  const temperatures = me?.features.sensors && isLocal && <Temperatures node={node} />;
  const notes = <NodeNotes node={node} />;
  const body = desk ? (
    <div className="grid grid-cols-2 items-start gap-x-6">
      <div>
        <Live node={node} />
        <GivenToGuests node={node} />
        {temperatures}
      </div>
      <div>
        <System node={node} />
        {notes}
        <BackupJobs />
        <AfterJobs node={node}>
          <SubscriptionCard node={node} />
        </AfterJobs>
      </div>
    </div>
  ) : (
    <>
      <Live node={node} />
      <GivenToGuests node={node} />
      {temperatures}
      <System node={node} />
      {notes}
      <BackupJobs />
      <AfterJobs node={node}>
        <SubscriptionCard node={node} />
        <PowerSection node={node} isLocal={isLocal} />
      </AfterJobs>
    </>
  );
  return (
    <>
      {!isLocal && <RemoteNodeNote node={node} local={local} />}
      <AttentionAbove node={node} isLocal={isLocal}>
        {body}
      </AttentionAbove>
    </>
  );
}
