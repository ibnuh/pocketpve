import { ArrowDown, ArrowUp, ChevronRight, Copy, Cpu, HardDrive, MemoryStick, Repeat } from "lucide-react";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatRate, formatRelative, rate, ratio } from "../../lib/format.ts";
import { useGuestConfig, useGuestFilesystems, useGuestRrd, useGuestStatus, useGuestTasks } from "../../lib/guest-queries.ts";
import type { GuestStatus } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "../../lib/guests.ts";
import { Card, ErrorState, Gap, KeyValue, Markdown, Meter, MeterRow, Section, Skeleton, SkeletonRows, Sparkline, Stat, TapWord, usageLevel, type KeyValueItem } from "../ui/index.ts";
import { useDesk } from "../../lib/media.ts";
import { toNum } from "../../lib/storage-queries.ts";
import { EditNotesSheet } from "./EditSheets.tsx";
import { GuestHa } from "../cluster/GuestHa.tsx";
import { PowerPanel } from "./PowerPanel.tsx";
import { normaliseInterfaces, parseFilesystems, splitPath, stopReason } from "./parse.ts";
import type { GuestFilesystem, GuestInterface } from "./parse.ts";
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

/** Share of the time some task was stalled on each resource; Metrics has the rest. Always one
 *  row: a row per resource, there only while it stalls, would move everything below it with
 *  every poll. Proxmox VE 8 does not report it. */
function pressureItem(s: GuestStatus | undefined): KeyValueItem | false {
  if (!s) return { label: "Pressure", value: <Skeleton className="ml-auto h-3.5 w-40" />, grow: true };
  const parts = (
    [
      ["CPU", s.pressurecpusome],
      ["IO", s.pressureiosome],
      ["RAM", s.pressurememorysome],
    ] as const
  ).flatMap(([name, some]) => {
    const v = toNum(some);
    return v === undefined ? [] : [`${name} ${v ? v.toFixed(1) : "0"}%`];
  });
  return parts.length > 0 && { label: "Pressure", value: parts.join(" · "), wrap: true, grow: true };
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
              {i.mac ? <span className="font-mono text-fg-3"><Gap />{i.mac}</span> : null}
            </span>
          </span>
          <Copy size={16} className="shrink-0 text-fg-3" aria-hidden />
        </button>
      ))}
    </>
  );
}

/** Shown before "Show all": the fullest come first, so what is folded away has more room. */
const FILESYSTEMS_SHOWN = 4;

function Filesystems({ list }: { list: GuestFilesystem[] }) {
  const [all, setAll] = useState(false);
  // Folding away a single row would save nothing: the button takes its place.
  const folds = list.length > FILESYSTEMS_SHOWN + 1;
  return (
    <Section
      title="Filesystems"
      action={folds ? <SectionButton onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${list.length}`}</SectionButton> : undefined}
    >
      <Card pad="none">
        {(folds && !all ? list.slice(0, FILESYSTEMS_SHOWN) : list).map((f) => {
          const [head, tail] = splitPath(f.mountpoint);
          return (
            <div key={`${f.name} ${f.mountpoint}`} className="px-gutter py-3" title={f.mountpoint}>
              <MeterRow label={head} tail={tail} value={f.fraction} detail={formatBytesPair(f.used, f.total)} />
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

const STOP_WORDS = { failed: "Start failed", shutdown: "Shut down", stop: "Stopped" };

/** One line above Start when a task explains why the guest is stopped. */
function WhyStopped({ gref }: { gref: GuestTabProps["gref"] }) {
  const tasks = useGuestTasks(gref);
  const why = stopReason(tasks.data ?? []);
  if (!why) return tasks.isPending ? <div className="mt-2 min-h-touch" /> : null;
  const { task, kind } = why;
  return (
    <Link to={`/tasks/${encodeURIComponent(task.upid)}`} className="pressable mt-2 flex min-h-touch items-center gap-2 rounded-control px-1 text-13 leading-snug text-fg-2">
      <span className="num min-w-0 flex-1 [overflow-wrap:anywhere]">
        {kind === "failed" && task.type.endsWith("reboot") ? "Reboot failed" : STOP_WORDS[kind]} {formatRelative((task.endtime ?? 0) * 1000)}
        <Gap />
        {/* PVE's own "start failed: " would say it twice. */}
        {kind === "failed" ? task.status?.replace(/^(start|reboot) failed:\s*/i, "") : `by ${task.tokenid || task.user}`}
      </span>
      <ChevronRight size={16} className="shrink-0 text-fg-3" aria-hidden />
    </Link>
  );
}

export function SummaryTab({ g, gref, block }: GuestTabProps) {
  const statusQ = useGuestStatus(gref);
  const configQ = useGuestConfig(gref);
  const s = statusQ.data;
  const cfg = configQ.data;
  const running = isRunning(g);
  const { paused, hasAgent, wantIps, ifQ, pending: ipsPending } = useGuestAddresses(g, gref);
  const template = !!g.template;
  const kind = GUEST_KIND[g.type];
  // A container has a disk figure of its own. A VM's agent is asked only once it has answered
  // for the addresses: a silent one is not made to wait for twice.
  const wantFs = g.type === "qemu" && wantIps && ifQ.data !== undefined;
  const fsQ = useGuestFilesystems(gref, wantFs);
  const filesystems = useMemo(() => parseFilesystems(fsQ.data), [fsQ.data]);

  const samples = useSamples(s, statusQ.dataUpdatedAt);
  const prev = samples[samples.length - 2];
  const cur = samples[samples.length - 1];
  const rrdQ = useGuestRrd(running ? gref : undefined, "hour");
  // A rate needs two polls; until then, the newest point of the hour history stands in.
  const r = (k: "netin" | "netout" | "diskread" | "diskwrite") =>
    prev
      ? rate({ t: prev.t, value: prev[k] }, cur && { t: cur.t, value: cur[k] })
      : rrdQ.data?.findLast((p) => p[k] !== undefined)?.[k];
  // Skeletons rather than dashes while the first rates may still come: what replaces a dash
  // would move.
  const rates = (label: string, down: "netin" | "diskread", up: "netout" | "diskwrite", downLabel: string, upLabel: string): KeyValueItem => {
    const [d, u] = [r(down), r(up)];
    return {
      label,
      value:
        d === undefined && u === undefined && rrdQ.isPending ? (
          <Skeleton className="ml-auto h-3.5 w-44" />
        ) : (
          <Rates down={d} up={u} downLabel={downLabel} upLabel={upLabel} />
        ),
      wrap: true,
      grow: true,
    };
  };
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

  // Until the guest itself has answered, the numbers the lists already show.
  const n: GuestStatus = s ?? g;
  const cpus = s?.cpus ?? g.maxcpu;
  const cpu = n.cpu;
  // Nothing until the history answers: a single sample would draw a dot that then moves.
  const cpuTrend = rrdQ.isPending ? [] : rrdCpu.length > 0 ? [...rrdCpu, cpu] : liveCpuSamples;
  const mem = ratio(n.mem, n.maxmem);
  const disk = ratio(n.disk, n.maxdisk);
  const swap = ratio(n.swap, n.maxswap);
  const metricsHref = `${guestPath(g)}?tab=metrics`;

  // Rows that only repeat the header or say "nothing here" are left out, and the section with them.
  const lock = s?.lock;
  const failed = !s && statusQ.isError;
  const facts: (KeyValueItem | false | undefined)[] = failed
    ? []
    : [
        !running && { label: "Cores", value: cpus },
        !running && { label: "Memory", value: formatBytes(n.maxmem ?? g.maxmem) },
        !running && { label: g.type === "lxc" ? "Root disk" : "Boot disk", value: formatBytes(n.maxdisk ?? g.maxdisk) },
        g.type === "qemu" &&
          !!s?.qmpstatus &&
          !["running", "stopped", "paused"].includes(s.qmpstatus) && { label: "QEMU state", value: s.qmpstatus },
        g.type === "qemu" &&
          (s ? s["running-qemu"] !== undefined : running) && {
            label: "QEMU version",
            value: s ? `${s["running-qemu"]}${s["running-machine"] ? ` · ${s["running-machine"]}` : ""}` : <Skeleton className="ml-auto h-3.5 w-28" />,
            wrap: true,
            grow: true,
          },
        g.type === "qemu" && {
          label: "Guest agent",
          grow: true,
          value:
            !hasAgent && configQ.isPending ? (
              <Skeleton className="ml-auto h-3.5 w-20" />
            ) : !hasAgent ? (
              "not enabled"
            ) : !running ? (
              "enabled"
            ) : ipsPending ? (
              <Skeleton className="ml-auto h-3.5 w-36" />
            ) : ifQ.isSuccess ? (
              "enabled · responding"
            ) : ifQ.isError ? (
              "enabled · not responding"
            ) : (
              "enabled"
            ),
        },
        // The list says so before the status does: the row is there from the start.
        (s ? !!s.ha?.managed : !!g.hastate) && { label: "HA", value: (s ? s.ha?.state : g.hastate) ?? "managed" },
        // The header chip already shows the lock the list knows about.
        !!lock && !g.lock && { label: "Lock", value: lock },
      ];

  const controls = !desk && !template && (
    <Section>
      <PowerPanel g={g} paused={paused} hasSerial={cfg?.serial0 !== undefined} consoleUnknown={g.type === "qemu" && configQ.isPending} block={block} />
      {/* Below the buttons: it comes late, and Start must not move under a finger. */}
      {!running && <WhyStopped gref={gref} />}
    </Section>
  );
  const errorState = failed && <ErrorState error={statusQ.error} onRetry={() => void statusQ.refetch()} retrying={statusQ.isFetching} />;
  const tileGrid = (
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
        sub={formatBytesPair(n.mem, n.maxmem)}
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
            sub={formatBytesPair(n.disk, n.maxdisk)}
            to={metricsHref}
          >
            <div className="flex h-3 items-end">
              <Meter value={disk} label="Root disk" warnAt={0.8} critAt={0.92} size="md" />
            </div>
          </Stat>
          <Stat
            label="Swap"
            icon={<Repeat size={14} aria-hidden />}
            value={!s ? <Skeleton className="my-1 h-6 w-10" /> : swap === undefined ? DASH : (swap * 100).toFixed(0)}
            unit={swap === undefined ? undefined : "%"}
            level={usageLevel(swap, 0.5, 0.9)}
            sub={!s ? "" : s.maxswap ? formatBytesPair(s.swap, s.maxswap) : "no swap"}
            to={metricsHref}
          >
            <div className="flex h-3 items-end">
              <Meter value={swap} label="Swap" warnAt={0.5} size="md" />
            </div>
          </Stat>
        </>
      )}
    </div>
  );
  const rateValues = (
    <Card pad="none" {...(desk ? {} : { className: "mt-2.5" })}>
      <KeyValue
        items={[
          rates("Network", "netin", "netout", "in", "out"),
          rates("Disk IO", "diskread", "diskwrite", "read", "write"),
          // The list knows it too, so the row is there from the start.
          g.type === "qemu" && n.memhost !== undefined && { label: "Host memory", value: formatBytes(n.memhost) },
          pressureItem(s),
        ]}
      />
    </Card>
  );
  // On the desktop the tiles run across both columns and these rows stand in one of them.
  const tiles = running && <Section title="Now">{tileGrid}</Section>;
  const rateCard = running && !failed && <Section>{rateValues}</Section>;
  const stateSection = (
    <>
      {facts.some(Boolean) && (
        <Section title={running ? "State" : "Resources"}>
          <Card pad="none">
            <KeyValue items={facts} />
          </Card>
        </Section>
      )}
    </>
  );
  const live = (
    <>
      {failed ? (
        errorState
      ) : running ? (
        <Section title="Now">
          {tileGrid}
          {rateValues}
        </Section>
      ) : null}

      {stateSection}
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
            {ipsPending ? (
              // As high as one address.
              <div role="status" aria-label="Loading" className="flex min-h-13 flex-col justify-center gap-2 px-gutter py-2">
                <Skeleton className="h-3.5 w-2/5" />
                <Skeleton className="h-3 w-3/5" />
              </div>
            ) : !wantIps ? (
              <p className="px-gutter py-4 text-sm text-fg-2">
                {paused ? "The VM is paused." : "Enable the QEMU guest agent in this VM to see its addresses and filesystems here."}
              </p>
            ) : ifQ.data !== undefined ? (
              <Addresses list={interfaces} showAll={showAll} />
            ) : (
              // Normal for a VM whose agent is not running (yet): say it quietly.
              <p className="px-gutter py-4 text-sm text-fg-2">
                {g.type === "qemu" ? "The guest agent is not responding, so addresses and filesystems are unknown." : "Addresses could not be read."}
              </p>
            )}
          </Card>
          {(ipsPending || (wantIps && visibleCount > 0)) && <p className="mt-1.5 px-1 text-xs text-fg-3"><TapWord /> an address to copy it.</p>}
        </Section>
      );
  // Only containers have updates to show, and only while running.
  const updates = !template && g.type === "lxc" && running && (
    <Suspense
      fallback={
        <Section title="Updates">
          <Card>
            <SkeletonRows count={2} />
          </Card>
        </Section>
      }
    >
      <GuestUpdates vmid={g.vmid} name={guestName(g)} node={g.node} running={running} type={g.type} />
    </Suspense>
  );
  const notesSection = (
    <Section title="Notes" action={cfg ? <SectionButton onClick={() => setEditNotes(true)}>{notes ? "Edit" : "Add"}</SectionButton> : undefined}>
      {!cfg ? (
        configQ.isError ? (
          <ErrorState error={configQ.error} onRetry={() => void configQ.refetch()} retrying={configQ.isFetching} />
        ) : (
          <Skeleton className="h-[54px] w-full rounded-card" />
        )
      ) : notes ? (
        <Card>
          <Markdown text={notes} collapsedHeight={240} />
        </Card>
      ) : (
        <Card>
          <p className="text-sm text-fg-2">No notes for this {kind.long.toLowerCase()}.</p>
        </Card>
      )}
    </Section>
  );

  // No card until there is something to say, and nothing under it: a slow agent's answer
  // then moves nothing.
  const disks = wantFs && filesystems.length > 0 && <Filesystems key={g.vmid} list={filesystems} />;

  // Under the live numbers: its rows come one by one, and the header already has the HA state.
  const ha = <GuestHa g={g} />;

  return (
    <>
      {desk ? (
        <>
          {/* The header has Start: this is why it is stopped. */}
          {!running && !template && (
            <div className="mb-4 -mt-2 empty:hidden">
              <WhyStopped gref={gref} />
            </div>
          )}
          {failed ? errorState : tiles}
          {/* Updates are the one long list: they take the wide column, and the rest moves beside them. */}
          <div className="grid grid-cols-[minmax(0,1fr)_23rem] items-start gap-x-6">
            <div>
              {updates || (
                <>
                  {rateCard}
                  {stateSection}
                  {running && notesSection}
                  {/* Last, as on a phone: they are read after all else and must not push the notes. */}
                  {disks}
                </>
              )}
            </div>
            <div>
              {updates && (
                <>
                  {rateCard}
                  {stateSection}
                </>
              )}
              {addresses}
              {/* A stopped guest has no addresses: its notes keep this column from being empty. */}
              {(updates || !running) && notesSection}
              {ha}
            </div>
          </div>
        </>
      ) : (
        <>
          {controls}
          {live}
          {addresses}
          {notesSection}
          {ha}
          {disks}
          {/* Last: it is read over SSH, which takes longest, and must not push the rest down. */}
          {updates}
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
