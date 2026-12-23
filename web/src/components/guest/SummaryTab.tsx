import { ArrowDown, ArrowUp, Copy, Cpu, HardDrive, MemoryStick, Repeat } from "lucide-react";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatRate, rate, ratio } from "../../lib/format.ts";
import { useGuestConfig, useGuestRrd, useGuestStatus } from "../../lib/guest-queries.ts";
import type { GuestStatus } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "../../lib/guests.ts";
import { Card, ErrorState, KeyValue, Markdown, Meter, Section, Skeleton, Sparkline, Stat, TapWord, usageLevel, type KeyValueItem } from "../ui/index.ts";
import { useDesk } from "../../lib/media.ts";
import { EditNotesSheet } from "./EditSheets.tsx";
import { GuestHa } from "../cluster/GuestHa.tsx";
import { PowerPanel } from "./PowerPanel.tsx";
import { formatPressure, normaliseInterfaces, pressureValue } from "./parse.ts";
import type { GuestInterface } from "./parse.ts";
import { SectionButton, copyText, useGuestAddresses } from "./shared.tsx";
import type { GuestTabProps } from "./shared.tsx";

const GuestUpdates = lazy(() => import("./CtUpdates.tsx").then((m) => ({ default: m.GuestUpdates })));

interface Sample {
  t: number;
  cpu: number | undefined;
  netin: number | undefined;
  netout: number | undefined;
  diskread: number | undefined;
  diskwrite: number | undefined;
}

/** Remember the last polls of status/current: IO rates need two samples of the
 *  cumulative counters, and the CPU tile draws its trend from them. One sample per
 *  fetch (keyed by dataUpdatedAt), so re-renders never produce a zero time delta. */
function useSamples(status: GuestStatus | undefined, updatedAt: number): Sample[] {
  const store = useRef<Sample[]>([]);
  const list = store.current;
  if (status && updatedAt && list[list.length - 1]?.t !== updatedAt) {
    list.push({ t: updatedAt, cpu: status.cpu, netin: status.netin, netout: status.netout, diskread: status.diskread, diskwrite: status.diskwrite });
    if (list.length > 60) list.shift();
  }
  return list;
}

function Rates({ down, up, downLabel, upLabel }: { down: number | undefined; up: number | undefined; downLabel: string; upLabel: string }) {
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-x-3 gap-y-0.5">
      <span className="inline-flex items-center gap-1 whitespace-nowrap">
        <ArrowDown size={13} className="shrink-0 text-fg-3" aria-label={downLabel} />
        {formatRate(down)}
      </span>
      <span className="inline-flex items-center gap-1 whitespace-nowrap">
        <ArrowUp size={13} className="shrink-0 text-fg-3" aria-label={upLabel} />
        {formatRate(up)}
      </span>
    </span>
  );
}

function pressureText(some: unknown, full: unknown): string | undefined {
  const s = pressureValue(some);
  const f = pressureValue(full);
  // No stall at all is not worth a row.
  if (!s && !f) return undefined;
  return `${formatPressure(s)} some · ${formatPressure(f)} full`;
}

function Addresses({ list, showAll }: { list: GuestInterface[]; showAll: boolean }) {
  const rows = list.flatMap((i) => i.addresses.filter((a) => showAll || !a.minor).map((a) => ({ i, a })));
  if (rows.length === 0) {
    return <p className="px-gutter py-4 text-sm text-fg-2">{list.length ? "Only loopback or link-local addresses." : "No address reported."}</p>;
  }
  return (
    <>
      {rows.map(({ i, a }) => (
        <button
          key={`${i.name}-${a.address}`}
          type="button"
          onClick={() => void copyText(a.address)}
          aria-label={`Copy ${a.address}`}
          className="pressable flex min-h-13 w-full items-center gap-3 px-gutter py-2 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="num block break-all font-mono text-sm leading-snug">
              {a.address}
              {a.prefix !== undefined && <span className="text-fg-3">/{a.prefix}</span>}
            </span>
            <span className="num block truncate text-xs leading-snug text-fg-2">
              {i.name}
              {i.mac ? <span className="font-mono text-fg-3"> {"·"} {i.mac}</span> : null}
            </span>
          </span>
          <Copy size={16} className="shrink-0 text-fg-3" aria-hidden />
        </button>
      ))}
    </>
  );
}

function Notes({ text }: { text: string }) {
  return (
    <Card>
      <Markdown text={text} collapsedHeight={240} />
    </Card>
  );
}

export function SummaryTab({ g, gref, block }: GuestTabProps) {
  const statusQ = useGuestStatus(gref);
  const configQ = useGuestConfig(gref);
  const s = statusQ.data;
  const cfg = configQ.data;
  const running = isRunning(g);
  const { paused, hasAgent, wantIps, ifQ } = useGuestAddresses(g, gref);
  const template = !!g.template;
  const kind = GUEST_KIND[g.type];

  const samples = useSamples(s, statusQ.dataUpdatedAt);
  const prev = samples[samples.length - 2];
  const cur = samples[samples.length - 1];
  const rrdQ = useGuestRrd(running ? gref : undefined, "hour");
  // A rate needs two polls; until then, the newest point of the hour history stands in.
  const r = (k: "netin" | "netout" | "diskread" | "diskwrite") =>
    prev
      ? rate({ t: prev.t, value: prev[k] }, cur && { t: cur.t, value: cur[k] })
      : rrdQ.data?.findLast((p) => p[k] !== undefined)?.[k];
  const rrdCpu = useMemo(() => {
    const pts = (rrdQ.data ?? []).map((p) => p.cpu);
    while (pts.length > 0 && pts[pts.length - 1] === undefined) pts.pop();
    return pts;
  }, [rrdQ.data]);
  const liveCpuSamples = samples.map((x) => x.cpu);

  const interfaces = useMemo(() => normaliseInterfaces(ifQ.data), [ifQ.data]);
  const [showAll, setShowAll] = useState(false);
  const minorCount = interfaces.reduce((n, i) => n + i.addresses.filter((a) => a.minor).length, 0);
  const visibleCount = interfaces.reduce((n, i) => n + i.addresses.filter((a) => showAll || !a.minor).length, 0);

  const [editNotes, setEditNotes] = useState(false);
  const desk = useDesk();
  const notes = typeof cfg?.description === "string" ? cfg.description.replace(/\s+$/, "") : "";

  const cpus = s?.cpus ?? g.maxcpu;
  const cpu = s?.cpu ?? g.cpu;
  const cpuTrend = rrdCpu.length > 0 ? [...rrdCpu, cpu] : liveCpuSamples;
  const mem = ratio(s?.mem ?? g.mem, s?.maxmem ?? g.maxmem);
  const disk = ratio(s?.disk, s?.maxdisk);
  const swap = ratio(s?.swap, s?.maxswap);
  const metricsHref = `${guestPath(g)}?tab=metrics`;

  // Rows that only repeat the header or say "nothing here" are left out, and the section with them.
  const lock = s?.lock;
  const facts: (KeyValueItem | false | undefined)[] = s
    ? [
        !running && { label: "Cores", value: cpus },
        !running && { label: "Memory", value: formatBytes(s.maxmem ?? g.maxmem) },
        !running && { label: g.type === "lxc" ? "Root disk" : "Boot disk", value: formatBytes(s.maxdisk ?? g.maxdisk) },
        g.type === "qemu" &&
          !!s.qmpstatus &&
          !["running", "stopped", "paused"].includes(s.qmpstatus) && { label: "QEMU state", value: s.qmpstatus },
        g.type === "qemu" &&
          s["running-qemu"] !== undefined && {
            label: "QEMU version",
            value: `${s["running-qemu"]}${s["running-machine"] ? ` · ${s["running-machine"]}` : ""}`,
            wrap: true,
          },
        g.type === "qemu" && {
          label: "Guest agent",
          value: !hasAgent
            ? "not enabled"
            : !running
              ? "enabled"
              : ifQ.isSuccess
                ? "enabled · responding"
                : ifQ.isError
                  ? "enabled · not responding"
                  : "enabled",
        },
        !!s.ha?.managed && { label: "HA", value: s.ha.state ?? "managed" },
        // The header chip already shows the lock the list knows about.
        !!lock && !g.lock && { label: "Lock", value: lock },
      ]
    : [];

  const controls = (
    <>
      {!template && (
        <Section>
          <PowerPanel g={g} paused={paused} hasSerial={cfg?.serial0 !== undefined} block={block} />
        </Section>
      )}
      <GuestHa g={g} />
    </>
  );
  const live = (
    <>
      {!s && statusQ.isError ? (
        <ErrorState error={statusQ.error} onRetry={() => void statusQ.refetch()} retrying={statusQ.isFetching} />
      ) : !s ? (
        <Section title="Now">
          <div className="grid grid-cols-2 gap-2.5">
            <Skeleton className="h-[116px] rounded-card" />
            <Skeleton className="h-[116px] rounded-card" />
          </div>
        </Section>
      ) : running ? (
        <Section title="Now">
          <div className={cx("grid grid-cols-2 gap-2.5", g.type === "lxc" && "desk:grid-cols-4")}>
            <Stat
              label="CPU"
              icon={<Cpu size={14} aria-hidden />}
              value={cpu === undefined ? DASH : (Math.max(0, cpu) * 100).toFixed(cpu < 0.1 ? 1 : 0)}
              unit="%"
              level={usageLevel(cpu, 0.8, 0.95)}
              sub={cpus ? `of ${cpus} ${cpus === 1 ? "core" : "cores"}` : undefined}
              to={metricsHref}
            >
              <Sparkline
                data={cpuTrend}
                floor={0.25}
                level={usageLevel(cpu, 0.8, 0.95)}
                label="CPU usage over the last hour"
              />
            </Stat>
            <Stat
              label="Memory"
              icon={<MemoryStick size={14} aria-hidden />}
              value={mem === undefined ? DASH : (mem * 100).toFixed(0)}
              unit="%"
              level={usageLevel(mem, 0.85, 0.95)}
              sub={formatBytesPair(s.mem, s.maxmem)}
              to={metricsHref}
            >
              <div className="flex h-7 items-end">
                <Meter value={mem} label="Memory" warnAt={0.85} critAt={0.95} size="md" />
              </div>
            </Stat>
            {g.type === "lxc" && (
              <>
                <Stat
                  label="Root disk"
                  icon={<HardDrive size={14} aria-hidden />}
                  value={disk === undefined ? DASH : (disk * 100).toFixed(0)}
                  unit="%"
                  level={usageLevel(disk, 0.8, 0.92)}
                  sub={formatBytesPair(s.disk, s.maxdisk)}
                  to={metricsHref}
                >
                  <div className="flex h-3 items-end">
                    <Meter value={disk} label="Root disk" warnAt={0.8} critAt={0.92} size="md" />
                  </div>
                </Stat>
                <Stat
                  label="Swap"
                  icon={<Repeat size={14} aria-hidden />}
                  value={swap === undefined ? DASH : (swap * 100).toFixed(0)}
                  unit={swap === undefined ? undefined : "%"}
                  level={usageLevel(swap, 0.5, 0.9)}
                  sub={s.maxswap ? formatBytesPair(s.swap, s.maxswap) : "no swap"}
                  to={metricsHref}
                >
                  <div className="flex h-3 items-end">
                    <Meter value={swap} label="Swap" warnAt={0.5} size="md" />
                  </div>
                </Stat>
              </>
            )}
          </div>
          <Card pad="none" className="mt-2.5">
            <KeyValue
              items={[
                { label: "Network", value: <Rates down={r("netin")} up={r("netout")} downLabel="in" upLabel="out" />, wrap: true },
                { label: "Disk IO", value: <Rates down={r("diskread")} up={r("diskwrite")} downLabel="read" upLabel="write" />, wrap: true },
                g.type === "qemu" && s.memhost !== undefined && { label: "Host memory", value: formatBytes(s.memhost) },
                pressureText(s.pressurecpusome, s.pressurecpufull) !== undefined && {
                  label: "CPU pressure",
                  value: pressureText(s.pressurecpusome, s.pressurecpufull),
                },
                pressureText(s.pressureiosome, s.pressureiofull) !== undefined && {
                  label: "IO pressure",
                  value: pressureText(s.pressureiosome, s.pressureiofull),
                },
                pressureText(s.pressurememorysome, s.pressurememoryfull) !== undefined && {
                  label: "Memory pressure",
                  value: pressureText(s.pressurememorysome, s.pressurememoryfull),
                },
              ]}
            />
          </Card>
        </Section>
      ) : null}

      {facts.some(Boolean) && (
        <Section title={running ? "State" : "Resources"}>
          <Card pad="none">
            <KeyValue items={facts} />
          </Card>
        </Section>
      )}
    </>
  );
  const addresses = running && (
        <Section
          title="IP addresses"
          action={
            minorCount > 0 ? (
              <SectionButton onClick={() => setShowAll(!showAll)}>{showAll ? "Hide local" : `Show all (${minorCount} local)`}</SectionButton>
            ) : undefined
          }
        >
          <Card pad="none">
            {!wantIps ? (
              <p className="px-gutter py-4 text-sm text-fg-2">
                {paused ? "The VM is paused." : "Enable the QEMU guest agent in this VM to see its addresses here."}
              </p>
            ) : ifQ.data !== undefined ? (
              <Addresses list={interfaces} showAll={showAll} />
            ) : ifQ.isError ? (
              // Normal for a VM whose agent is not running (yet): say it quietly.
              <p className="px-gutter py-4 text-sm text-fg-2">
                {g.type === "qemu" ? "The guest agent is not responding, so addresses are unknown." : "Addresses could not be read."}
              </p>
            ) : (
              <div className="space-y-3 p-4">
                <Skeleton className="h-4 w-2/5" />
                <Skeleton className="h-3 w-1/4" />
              </div>
            )}
          </Card>
          {wantIps && visibleCount > 0 && <p className="mt-1.5 px-1 text-xs text-fg-3"><TapWord /> an address to copy it.</p>}
        </Section>
      );
  // Only containers have updates to show, and only while running.
  const updates = !template && g.type === "lxc" && running && (
    <Suspense fallback={null}>
      <GuestUpdates vmid={g.vmid} name={guestName(g)} node={g.node} running={running} type={g.type} />
    </Suspense>
  );
  const notesSection = (
    <Section title="Notes" action={cfg ? <SectionButton onClick={() => setEditNotes(true)}>{notes ? "Edit" : "Add"}</SectionButton> : undefined}>
      {!cfg ? (
        configQ.isError ? (
          <ErrorState error={configQ.error} onRetry={() => void configQ.refetch()} retrying={configQ.isFetching} />
        ) : (
          <Skeleton className="h-16 w-full rounded-card" />
        )
      ) : notes ? (
        <Notes text={notes} />
      ) : (
        <Card>
          <p className="text-sm text-fg-2">No notes for this {kind.long.toLowerCase()}.</p>
        </Card>
      )}
    </Section>
  );

  return (
    <>
      {desk ? (
        <div className="grid grid-cols-[minmax(0,1fr)_23rem] items-start gap-x-6">
          <div>
            {live}
            {notesSection}
          </div>
          <div>
            {controls}
            {addresses}
            {updates}
          </div>
        </div>
      ) : (
        <>
          {controls}
          {live}
          {addresses}
          {updates}
          {notesSection}
        </>
      )}

      <EditNotesSheet
        open={editNotes}
        onClose={() => setEditNotes(false)}
        gref={gref}
        name={guestName(g)}
        idLabel={`${kind.short} ${g.vmid}`}
        block={block}
        value={notes}
      />
    </>
  );
}
