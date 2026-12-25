import { ArchiveX, CalendarClock, Download, Power, RotateCw, ShieldAlert, SquareTerminal, TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { app, errorMessage, pve, pvePath } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { useDesk } from "../../lib/media.ts";
import { DASH, formatBytes, formatBytesPair, formatDateTime, formatPercent, formatUptime, ratio, shortPveVersion } from "../../lib/format.ts";
import { GUEST_KIND, isRunning } from "../../lib/guests.ts";
import { useNow } from "../../lib/hooks.ts";
import {
  backupSelection,
  certCommonName,
  daysUntil,
  neverPrunes,
  pruneSummary,
  useBackupJobs,
  useCertificates,
  useNotBackedUp,
  useNodeConfig,
  useSubscription,
} from "../../lib/node-queries.ts";
import type { NodeStatusFull } from "../../lib/node-queries.ts";
import { isNode } from "../../lib/pve-types.ts";
import type { NodeResource } from "../../lib/pve-types.ts";
import type { SensorReading, Sensors } from "../../lib/pve-types.ts";
import { mutationBlock, qk, queryClient, useGuests, useNodeStatus, useRebootRequired, useResources, useSensors, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { toast } from "../../lib/toast.ts";
import { NotesSheet } from "../guest/EditSheets.tsx";
import { useBackupSkips } from "../../lib/backups.ts";
import { isSkipped } from "../../../../server/src/backup-skips.ts";
import { DismissSheet, type DismissGuest } from "../backup/DismissSheet.tsx";
import { RebootBanner } from "./RebootBanner.tsx";
import { GivenToGuests } from "./GivenToGuests.tsx";
import { recallHeight, rememberHeight, useSettled } from "./layout-memory.ts";
import { RemoteNodeNote } from "../cluster/RemoteNodeNote.tsx";
import { nodeQuery } from "../../lib/cluster.ts";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { useUrlParam } from "./url.ts";
import { SectionButton } from "../guest/shared.tsx";
import {
  After,
  Button,
  Card,
  ConfirmSheet,
  ErrorState,
  KeyValue,
  ListRow,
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
import { tempLevel, threshold } from "../../lib/temp-level.ts";
import { sameSession } from "../../lib/host-memory.ts";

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
// Temperatures
// ---------------------------------------------------------------------------------------

const SCALE_MIN = 20;

function chipName(chip: string): string {
  if (/^(coretemp|k10temp|zenpower|cpu_thermal)/.test(chip)) return "CPU";
  if (/^nvme/.test(chip)) return "NVMe drive";
  if (/^(drivetemp|scsi)/.test(chip)) return "Drive";
  if (/^jc42/.test(chip)) return "Memory module";
  if (/^acpitz/.test(chip)) return "ACPI thermal zone";
  if (/^(r8169|igc|igb|ixgbe|mlx|iwlwifi|e1000)/.test(chip)) return "Network adapter";
  if (/wmi|^(nct|it8|f71|w83|asus|gigabyte)/.test(chip)) return "Mainboard";
  if (/^(amdgpu|nouveau|nvidia|radeon|i915)/.test(chip)) return "GPU";
  return "Sensor";
}

function TempCell({ r, max }: { r: SensorReading; max: number }) {
  const level = tempLevel(r);
  const pos = (t: number) => `${Math.min(100, Math.max(0, ((t - SCALE_MIN) / (max - SCALE_MIN)) * 100))}%`;
  const high = threshold(r.high);
  const crit = threshold(r.crit);
  const limits = [high !== undefined ? `high ${Math.round(high)}°` : "", crit !== undefined && crit !== high ? `critical ${Math.round(crit)}°` : ""]
    .filter(Boolean)
    .join(", ");
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate text-13 text-fg-2">{r.label}</span>
        <span className={cx("num flex shrink-0 items-center gap-1 text-13 font-semibold", level === "crit" ? "text-err" : level === "warn" ? "text-warn" : "text-fg")}>
          {level !== "normal" && <TriangleAlert size={12} aria-label={level === "crit" ? "critical" : "warning"} />}
          {r.temp.toFixed(r.temp >= 100 ? 0 : 1).replace(/\.0$/, "")}°
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${r.label} temperature`}
        aria-valuemin={SCALE_MIN}
        aria-valuemax={max}
        aria-valuenow={Math.round(r.temp)}
        aria-valuetext={`${Math.round(r.temp)} °C${limits ? ` (${limits})` : ""}`}
        title={limits || undefined}
        className="relative mt-1.5 h-1.5"
      >
        <div className="absolute inset-0 overflow-hidden rounded-full bg-track">
          <div
            className={cx("h-full rounded-full", level === "crit" ? "bg-err" : level === "warn" ? "bg-warn" : "bg-accent")}
            style={{ width: pos(r.temp) }}
          />
        </div>
        {/* Threshold ticks: where "high" and "critical" start on this scale. */}
        {high !== undefined && <span aria-hidden className="absolute -inset-y-[3px] w-0.5 rounded-full bg-warn" style={{ left: pos(high) }} />}
        {crit !== undefined && crit !== high && (
          <span aria-hidden className="absolute -inset-y-[3px] w-0.5 rounded-full bg-err" style={{ left: pos(crit) }} />
        )}
      </div>
    </div>
  );
}

/** lm-sensors is missing on the host: offer to install it over SSH, after a confirmation. */
function InstallSensors({ node }: { node: string }) {
  const me = useSession();
  const block = mutationBlock(me);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const install = async () => {
    setBusy(true);
    try {
      const current = sameSession();
      const result = await app.post<Sensors>("host/sensors/install");
      if (current()) queryClient.setQueryData(qk.sensors, result);
      toast(result.available ? "lm-sensors installed" : "lm-sensors installed, but no temperature sensors were found", {
        tone: result.available ? "ok" : "info",
      });
    } catch (e) {
      toast("Could not install lm-sensors", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Temperatures">
      <Card>
        <p className="text-13 leading-relaxed text-fg-2">
          <span className="font-mono">lm-sensors</span> is not installed on <span className="font-mono">{node}</span>, so
          there are no temperature readings. PocketPVE can install it for you over SSH.
        </p>
        <div className="mt-3">
          <Button full loading={busy} disabled={!!block} onClick={() => setConfirm(true)} icon={<Download size={18} aria-hidden />}>
            Install lm-sensors
          </Button>
          {block && <p className="mt-2 text-xs text-fg-3">{block}</p>}
        </div>
      </Card>
      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => void install()}
        title="Install lm-sensors?"
        subject={node}
        subjectDetail="Proxmox host"
        message="Runs apt-get install lm-sensors on the host over SSH. It only adds the package; nothing is restarted."
        confirmLabel="Install"
        {...(block ? { blocked: block } : {})}
      />
    </Section>
  );
}

const LEGEND = (
  <span className="flex items-center gap-3 text-2xs text-fg-2">
    <span className="flex items-center gap-1">
      <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-warn" />
      high
    </span>
    <span className="flex items-center gap-1">
      <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-err" />
      critical
    </span>
  </span>
);

/** Three chips of the height of real ones: CPU, a drive and one more. */
function TemperaturesSkeleton() {
  return (
    <Section title="Temperatures" action={LEGEND}>
      <Card pad="none">
        {[0, 1, 2].map((i) => (
          <div key={i} role="status" aria-label="Loading" className="px-gutter py-3">
            <Skeleton className="mb-2.5 h-[21px] w-40" />
            <Skeleton className="h-[30px] w-full" />
          </div>
        ))}
      </Card>
    </Section>
  );
}

function Temperatures({ node }: { node: string }) {
  const sensors = useSensors();
  const chips = useMemo(() => {
    const map = new Map<string, SensorReading[]>();
    for (const r of sensors.data?.readings ?? []) {
      if (typeof r.temp !== "number" || !Number.isFinite(r.temp)) continue;
      const list = map.get(r.chip);
      if (list) list.push(r);
      else map.set(r.chip, [r]);
    }
    return [...map.entries()];
  }, [sensors.data]);

  if (!sensors.data) {
    return sensors.isError ? (
      <Section title="Temperatures">
        <Card pad="none">
          <ErrorState error={sensors.error} onRetry={() => void sensors.refetch()} />
        </Card>
      </Section>
    ) : (
      <TemperaturesSkeleton />
    );
  }
  if (sensors.data.reason === "not-installed") return <InstallSensors node={node} />;
  if (!sensors.data.available || chips.length === 0) {
    return (
      <Section title="Temperatures">
        <Card>
          <p className="text-13 leading-relaxed text-fg-2">
            {sensors.data.available
              ? "No temperature sensors were found on the host. Running sensors-detect on the host may find more."
              : sensors.data.reason === "unreachable"
                ? "No readings: the server could not reach the host over SSH."
                : "No readings: the server could not run sensors on the host."}
          </p>
        </Card>
      </Section>
    );
  }
  // One scale for every bar, so lengths compare across chips.
  const max = Math.max(110, ...chips.flatMap(([, list]) => list.flatMap((r) => [r.temp, threshold(r.high) ?? 0, threshold(r.crit) ?? 0]))) + 5;
  return (
    <Section
      title="Temperatures"
      action={LEGEND}
    >
      <Card pad="none">
        {chips.map(([chip, list]) => {
          const hottest = list.reduce((a, b) => (b.temp > a.temp ? b : a));
          return (
            <div key={chip} className="px-gutter py-3">
              <div className="mb-2.5 flex items-baseline gap-2">
                <span className="text-15 font-medium">{chipName(chip)}</span>
                <span className="min-w-0 truncate font-mono text-2xs text-fg-3">{chip}</span>
                {list.length > 1 && <span className="num ml-auto shrink-0 text-xs text-fg-2">max {Math.round(hottest.temp)}°C</span>}
              </div>
              <div className={cx("grid gap-x-5 gap-y-3", list.length > 1 ? "grid-cols-2" : "grid-cols-1")}>
                {list.map((r, i) => (
                  <TempCell key={`${r.label}-${i}`} r={r} max={max} />
                ))}
              </div>
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------
// Things that need attention
// ---------------------------------------------------------------------------------------

/** Longest the screen waits for "Needs attention": the reboot check goes over SSH. */
const ATTENTION_MS = 1500;

/** What `Attention` will say. It stands above everything else, so the answers are shown all at
 *  once and, the first time, what follows waits for them. */
function useAttention(node: string, isLocal: boolean) {
  const missing = useNotBackedUp();
  const skips = useBackupSkips();
  const certs = useCertificates(node);
  const now = useNow(60_000);
  const expiring = (certs.data ?? [])
    .map((c) => ({ c, days: daysUntil(c.notafter, now) }))
    .filter((x) => x.days !== undefined && x.days < 30 && x.c.filename !== "pve-root-ca.pem");
  const guests = (missing.data ?? []).filter((g) => !isSkipped(skips.data?.guests ?? [], g));
  const local = useLocalNode();
  // The reboot check runs on the node behind SSH_TARGET (or PVE_URL): it says nothing about others.
  const { data: rebootQ, isPending: rebootPending } = useRebootRequired();
  const reboot = isLocal ? rebootQ : undefined;
  const pending = missing.isPending || skips.isPending || certs.isPending || (isLocal && rebootPending);
  return { guests, expiring, reboot, local, settled: useSettled(!pending, ATTENTION_MS) };
}

function Attention({ node, data: { guests, expiring, reboot, local } }: { node: string; data: ReturnType<typeof useAttention> }) {
  const [dismiss, setDismiss] = useState(false);
  const hasExpiredCert = expiring.some(({ days }) => days !== undefined && days < 0);
  if (guests.length === 0 && expiring.length === 0 && !reboot?.required) return null;
  return (
    <Section title="Needs attention">
      {reboot?.required && (
        <Card tone="warn" className="mb-3">
          <RebootBanner status={reboot} />
        </Card>
      )}
      {guests.length > 0 && (
        <Card pad="none" tone="warn" className="mb-3">
          <div className="flex items-start gap-3 bg-warn-soft px-gutter py-3 text-warn">
            <ArchiveX size={18} className="mt-0.5 shrink-0" aria-hidden />
            <div className="min-w-0">
              <div className="text-15 font-semibold">
                <span className="num">{guests.length}</span> {guests.length === 1 ? "guest is" : "guests are"} not in any backup job
              </div>
              <div className="text-13 leading-snug">
                No scheduled backup covers them. Add them to a job, or dismiss those that need none.{" "}
                <Link to="/backups?tab=coverage&show=nojob" className="font-medium underline">
                  Backup coverage
                </Link>
              </div>
              <Button size="sm" className="mt-2.5" onClick={() => setDismiss(true)}>
                Dismiss
              </Button>
            </div>
          </div>
          {guests.map((g) => {
            const type = g.type === "qemu" ? ("qemu" as const) : g.type === "lxc" ? ("lxc" as const) : undefined;
            return (
              <ListRow
                key={g.vmid}
                title={g.name ?? `Guest ${g.vmid}`}
                subtitle={<span className="num">{type ? GUEST_KIND[type].short : "Guest"} {g.vmid}</span>}
                {...(type ? { to: `/guests/${type}/${g.vmid}`, chevron: true } : {})}
              />
            );
          })}
        </Card>
      )}
      {dismiss && (
        <DismissSheet guests={guests.filter((g): g is DismissGuest => g.type === "qemu" || g.type === "lxc")} onClose={() => setDismiss(false)} />
      )}
      {expiring.length > 0 && (
        <Card pad="none" tone={hasExpiredCert ? "err" : "warn"}>
          {expiring.map(({ c, days }) => (
            <ListRow
              key={c.filename ?? c.fingerprint}
              to={`/node?tab=network${nodeQuery(node, local, "&")}`}
              chevron
              leading={<ShieldAlert size={18} className={days !== undefined && days < 0 ? "text-err" : "text-warn"} aria-hidden />}
              title={days !== undefined && days < 0 ? "Certificate has expired" : `Certificate expires in ${days} days`}
              subtitle={<Meta items={[c.filename ?? "certificate", certCommonName(c.subject) ?? ""]} />}
            />
          ))}
        </Card>
      )}
    </Section>
  );
}

/** `Attention` and everything under it. A height remembered from the last visit holds its place
 *  while it loads; without one, what is below is not drawn until it is known. */
function AttentionAbove({ node, isLocal, children }: { node: string; isLocal: boolean; children: ReactNode }) {
  const data = useAttention(node, isLocal);
  const name = isLocal ? "attention" : "attention-other";
  const [height] = useState(() => recallHeight(name));
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A section's margin stays inside a flow-root box, so it is measured with it.
    if (data.settled && box.current) rememberHeight(name, box.current.offsetHeight);
  });
  return (
    <>
      <div ref={box} className="flow-root">
        {data.settled ? (
          <Attention node={node} data={data} />
        ) : height ? (
          <div aria-hidden style={{ height }}>
            <Skeleton className="h-[calc(100%-1.25rem)] rounded-card" />
          </div>
        ) : null}
      </div>
      <After ready={data.settled || height !== undefined}>{children}</After>
    </>
  );
}

// ---------------------------------------------------------------------------------------
// System, backups, subscription
// ---------------------------------------------------------------------------------------

function System({ node }: { node: string }) {
  const status = useNodeStatus(node);
  const s = status.data;
  const boot = s?.["boot-info"];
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

// ---------------------------------------------------------------------------------------
// Power
// ---------------------------------------------------------------------------------------

type PowerCommand = "reboot" | "shutdown";

function PowerSection({ node, isLocal }: { node: string; isLocal: boolean }) {
  const me = useSession();
  const local = useLocalNode();
  const all = useGuests().data;
  const guests = useMemo(() => all?.filter((g) => g.node === node), [all, node]);
  const [cmd, setCmd] = useState<PowerCommand | undefined>();
  const [last, setLast] = useState<PowerCommand>("reboot");
  const block = mutationBlock(me);
  const running = (guests ?? []).filter(isRunning);
  const vms = running.filter((g) => g.type === "qemu").length;
  const cts = running.length - vms;
  const open = (c: PowerCommand) => {
    setLast(c);
    setCmd(c);
  };
  const shown = cmd ?? last;
  const reboot = shown === "reboot";
  // "Reboot node…" in a reboot-required banner links here with ?power=reboot.
  const [asked, clearAsked] = useUrlParam<"" | "reboot">("power", "", ["reboot"]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asked !== "reboot") return;
    clearAsked("");
    ref.current?.scrollIntoView({ block: "center" });
    setLast("reboot");
    setCmd("reboot");
  }, [asked, clearAsked]);

  return (
    <div ref={ref}>
      <Section title="Power">
        <Card>
          <Button full variant="secondary" to={`/console/node${nodeQuery(node, local)}`} icon={<SquareTerminal size={18} aria-hidden />}>
            Open node shell
          </Button>
          {!isLocal && me?.features.nodeShell === "ssh" && (
            <p className="mt-2 text-13 leading-snug text-fg-3">
              The root shell over SSH only reaches {local ?? "the node behind SSH_TARGET"}. Here the shell is PVE&apos;s terminal, which opens at a{" "}
              <span className="font-mono">login:</span> prompt.
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Button variant="danger-soft" full disabled={!!block} icon={<RotateCw size={18} aria-hidden />} onClick={() => open("reboot")}>
              Reboot
            </Button>
            <Button variant="danger-soft" full disabled={!!block} icon={<Power size={18} aria-hidden />} onClick={() => open("shutdown")}>
              Shut down
            </Button>
          </div>
          <p className={cx("mt-3 text-13 leading-snug", block ? "text-warn" : "text-fg-3")}>
            {block ?? "Rebooting or shutting down the node stops every guest on it, including the one this app runs in."}
          </p>
        </Card>
        <ConfirmSheet
          open={cmd !== undefined}
          onClose={() => setCmd(undefined)}
          onConfirm={() =>
            runTask(reboot ? `Reboot ${node}` : `Shut down ${node}`, () =>
              pve.post(pvePath("nodes", node, "status"), { command: shown }),
            )
          }
          title={reboot ? "Reboot the whole node?" : "Shut down the whole node?"}
          subject={node}
          subjectDetail={
            guests
              ? `${running.length} running ${running.length === 1 ? "guest" : "guests"} (${vms} ${vms === 1 ? "VM" : "VMs"}, ${cts} ${cts === 1 ? "CT" : "CTs"})`
              : "Proxmox VE host"
          }
          message={
            <>
              {guests ? (
                <>
                  All <span className="num font-semibold text-fg">{running.length}</span> running guests are shut down first.{" "}
                </>
              ) : (
                "Every running guest is shut down first. "
              )}
              {isLocal ? "PocketPVE itself runs in a VM on this host, so this app goes offline too. " : ""}
              {reboot
                ? "Guests set to start at boot come back when the node is up again; that takes a few minutes."
                : "Nothing comes back by itself: someone has to press the power button on the machine."}
            </>
          }
          confirmLabel={reboot ? `Reboot ${node}` : `Shut down ${node}`}
          typeToConfirm={node}
          {...(block ? { blocked: block } : {})}
        />
      </Section>
    </div>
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
  const power = <PowerSection node={node} isLocal={isLocal} />;
  const body = desk ? (
    <div className="grid grid-cols-2 items-start gap-x-6">
      <div>
        <Live node={node} />
        <GivenToGuests node={node} />
        {temperatures}
      </div>
      <div>
        <System node={node} />
        {power}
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
        {power}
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
