import { AlertsButton } from "../components/AlertsButton.tsx";
import { ApprovalsButton } from "../components/ApprovalsButton.tsx";
import { Activity, ChevronRight, CircleAlert, Clock, Cpu, LoaderCircle, MemoryStick, Settings as SettingsIcon, Thermometer, TriangleAlert, type LucideIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import {
  DASH,
  formatBytes,
  formatBytesPair,
  formatPercent,
  formatRelative,
  formatTemp,
  ratio,
} from "../lib/format.ts";
import { guestCounts, topByCpu, topByMem, topConsumers, type ConsumerRowData } from "../lib/home-data.ts";
import { useNow } from "../lib/hooks.ts";
import { useDesk } from "../lib/media.ts";
import { isNode } from "../lib/pve-types.ts";
import type { ClusterResource, NodeResource, NodeStatus, PveTask, SensorReading } from "../lib/pve-types.ts";
import { NodesSection } from "../components/cluster/NodesSection.tsx";
import { clusterStorages } from "../lib/cluster.ts";
import {
  isConsoleTask,
  isFailedTask,
  isRunningTask,
  nodeHeadline,
  useClusterTasks,
  useNodeName,
  useNodeRrd,
  useNodeStatus,
  useResources,
  useSensors,
  useSession,
  useStorages,
} from "../lib/queries.ts";
import { describeTask } from "../lib/tasks.ts";
import { HostBar } from "../components/HostSwitcher.tsx";
import { HostCards, NeedsAttention } from "../components/home/AllHosts.tsx";
import { AllFavourites, HostFavourites } from "../components/home/Favourites.tsx";
import { HostDown } from "../components/HostDown.tsx";
import { useHostDown } from "../lib/host-down.ts";
import { FullHint } from "../components/storage/FullHint.tsx";
import { BackupsHomeRow } from "../components/backup/BackupsHomeRow.tsx";
import { findForecast, forecastLevel, useStorageForecasts } from "../lib/forecast.ts";
import { currentHost, useHostId } from "../lib/host.ts";
import { hostsLine, setHomeView, topStorages, useOverview, type HostsLine } from "../lib/overview.ts";
import {
  After,
  Card,
  ErrorState,
  Gap,
  IconButton,
  Meta,
  Meter,
  MeterRow,
  Page,
  Section,
  Segmented,
  Skeleton,
  SkeletonMeters,
  Sparkline,
  Stat,
  StatusDot,
  usageLevel,
} from "../components/ui/index.ts";
import type { UsageLevel } from "../components/ui/index.ts";
import { tempLevel } from "../lib/temp-level.ts";

/** The CPU package temperature out of whatever `sensors` reports. */
function cpuTemp(readings: SensorReading[] | undefined): SensorReading | undefined {
  if (!readings?.length) return undefined;
  const cpu = readings.filter((r) => /coretemp|k10temp|zenpower|cpu_thermal|cpu/i.test(r.chip));
  const pool = cpu.length ? cpu : readings;
  return (
    pool.find((r) => /package|tctl|tdie/i.test(r.label)) ?? pool.reduce((a, b) => (b.temp > a.temp ? b : a))
  );
}

const ICON = 14;

/** A tile's icon; in a warning band a triangle, so that the level is not its colour alone. */
function statIcon(Icon: LucideIcon, level: UsageLevel) {
  if (level === "normal") return <Icon size={ICON} aria-hidden />;
  return <TriangleAlert size={ICON} className={level === "crit" ? "text-err" : "text-warn"} aria-label={level === "crit" ? "critical" : "warning"} />;
}

const NodeHealth = memo(function NodeHealth({ node }: { node: string | undefined }) {
  const status = useNodeStatus(node);
  const rrd = useNodeRrd(node, "hour");
  const sensors = useSensors();
  // nodes/{node}/status reports cpu 0 until pvestatd has two samples: fall back to the
  // value from the shared resources poll. Only then: otherwise the select yields undefined
  // every time and the resources poll does not render this section a second time.
  const needCpu = !!status.data && !status.data.cpu;
  const nodeCpu = useResources(
    useCallback((d: ClusterResource[]) => (needCpu ? d.find((r): r is NodeResource => isNode(r) && r.node === node)?.cpu : undefined), [needCpu, node]),
  ).data;
  const s = status.data ? { ...status.data, cpu: status.data.cpu || nodeCpu || status.data.cpu } : undefined;

  const series = useMemo(() => {
    const pts = rrd.data ?? [];
    return {
      cpu: pts.map((p) => p.cpu),
      mem: pts.map((p) => (p.memused !== undefined && p.memtotal ? p.memused / p.memtotal : undefined)),
      load: pts.map((p) => p.loadavg),
    };
  }, [rrd.data]);

  if (!s && status.isError) {
    return <ErrorState error={status.error} onRetry={() => void status.refetch()} retrying={status.isFetching} />;
  }
  if (!s) {
    return (
      <div className="grid grid-cols-2 gap-2.5 sm:max-wide:grid-cols-4 desk:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[130px] rounded-card" />
        ))}
      </div>
    );
  }

  const mem = ratio(s.memory?.used, s.memory?.total);
  const cpuLevel = usageLevel(s.cpu, 0.8, 0.95);
  const memLevel = usageLevel(mem, 0.85, 0.95);
  const cpus = s.cpuinfo?.cpus;
  const load = (s.loadavg ?? []).map((l) => Number(l));
  const load1 = load[0];
  const loadLevel: UsageLevel =
    cpus && load1 !== undefined && Number.isFinite(load1) ? usageLevel(load1 / cpus, 0.8, 1.2) : "normal";
  const temp = cpuTemp(sensors.data?.available ? sensors.data.readings : undefined);
  const swap = ratio(s.swap?.used, s.swap?.total);

  return (
    <div className="grid grid-cols-2 gap-2.5 sm:max-wide:grid-cols-4 desk:grid-cols-4">
      <Stat
        label="CPU"
        icon={statIcon(Cpu, cpuLevel)}
        value={s.cpu === undefined ? DASH : (Math.max(0, s.cpu) * 100).toFixed(s.cpu < 0.1 ? 1 : 0)}
        unit="%"
        level={cpuLevel}
        sub={`IO wait ${formatPercent(s.wait)}`}
        to="/node?tab=metrics"
      >
        <Sparkline data={[...series.cpu, s.cpu]} floor={0.25} level={cpuLevel} label="CPU usage over the last hour" />
      </Stat>
      <Stat
        label="Memory"
        icon={statIcon(MemoryStick, memLevel)}
        value={mem === undefined ? DASH : (mem * 100).toFixed(0)}
        unit="%"
        level={memLevel}
        sub={formatBytesPair(s.memory?.used, s.memory?.total)}
        to="/node?tab=metrics"
      >
        <Sparkline data={[...series.mem, mem]} max={1} level={memLevel} label="Memory usage over the last hour" />
      </Stat>
      <Stat
        label="Load"
        icon={statIcon(Activity, loadLevel)}
        value={load1 !== undefined && Number.isFinite(load1) ? load1.toFixed(2) : DASH}
        level={loadLevel}
        sub={<Meta items={[`5m ${s.loadavg?.[1] ?? DASH}`, `15m ${s.loadavg?.[2] ?? DASH}`]} />}
        to="/node?tab=metrics"
      >
        <Sparkline data={[...series.load, load1]} floor={1} color="fg-2" level={loadLevel} label="Load average over the last hour" />
      </Stat>
      {temp ? (
        <Stat
          label="CPU temp"
          icon={statIcon(Thermometer, tempLevel(temp))}
          value={Math.round(temp.temp)}
          unit={"°C"}
          level={tempLevel(temp)}
          sub={temp.crit ? `critical at ${formatTemp(temp.crit)}` : temp.label}
          to="/node?tab=overview"
        >
          <div className="flex h-7 items-end">
            <Meter
              value={ratio(temp.temp - 20, (temp.crit && temp.crit > 0 ? temp.crit : 100) - 20)}
              label="CPU temperature"
              warnAt={0.8}
              critAt={0.93}
              size="md"
            />
          </div>
        </Stat>
      ) : (
        <Stat
          label="Swap"
          icon={statIcon(Clock, usageLevel(swap, 0.5, 0.9))}
          value={swap === undefined ? DASH : (swap * 100).toFixed(0)}
          unit={swap === undefined ? undefined : "%"}
          level={usageLevel(swap, 0.5, 0.9)}
          sub={s.swap?.total ? formatBytesPair(s.swap.used, s.swap.total) : "no swap"}
          to="/node?tab=metrics"
        >
          <div className="flex h-7 items-end">
            <Meter value={swap} label="Swap" warnAt={0.5} size="md" />
          </div>
        </Stat>
      )}
    </div>
  );
});

const selectRootfs = (s: NodeStatus) => s.rootfs;

/** Its own subscription: the node status answer changes every poll, its rootfs rarely. */
const RootRow = memo(function RootRow({ node }: { node: string | undefined }) {
  const root = useNodeStatus(node, selectRootfs).data;
  return (
    <div className="flex items-center gap-2 px-gutter py-3">
      <div className="min-w-0 flex-1">
        <MeterRow
          label="Root filesystem"
          hint="/"
          value={ratio(root?.used, root?.total)}
          detail={formatBytesPair(root?.used, root?.total)}
          detailRight={root ? `${formatBytes(root.avail ?? root.free)} free` : undefined}
        />
      </div>
      {/* Lines its numbers up with the rows that have a chevron. */}
      <span className="-mr-1 w-[18px] shrink-0" aria-hidden />
    </div>
  );
});

/** One storage row, on primitives: a poll that did not move this storage's numbers skips it. */
const StorageRow = memo(function StorageRow({
  storage,
  kind,
  disk,
  maxdisk,
  forecast,
  link,
}: {
  storage: string;
  kind: string;
  disk: number | undefined;
  maxdisk: number | undefined;
  forecast: ReturnType<typeof findForecast>;
  link: boolean;
}) {
  const row = (
    <MeterRow
      label={storage}
      hint={kind || undefined}
      value={ratio(disk, maxdisk)}
      detail={formatBytesPair(disk, maxdisk)}
      detailRight={
        maxdisk ? (
          <>
            {formatBytes(Math.max(0, maxdisk - (disk ?? 0)))} free
            <FullHint f={forecast} />
          </>
        ) : undefined
      }
    />
  );
  // The storage pages show the local node's storages; another node's has no page here.
  return link ? (
    <Link to={`/storage/${encodeURIComponent(storage)}`} className="group pressable flex items-center gap-2 px-gutter py-3">
      <div className="min-w-0 flex-1">{row}</div>
      <ChevronRight size={18} className="-mr-1 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
    </Link>
  ) : (
    <div className="px-gutter py-3">{row}</div>
  );
});

/** With the root filesystem above them, four rows: the rest are behind "All storage". */
const HOME_STORAGES = 3;
/** The desktop has the room for more of both lists. */
const DESK_STORAGES = 6;
const DESK_CONSUMERS = 8;

const StorageSection = memo(function StorageSection({ node }: { node: string | undefined }) {
  const storages = useStorages();
  const forecasts = useStorageForecasts().data;
  const limit = useDesk() ? DESK_STORAGES : HOME_STORAGES;
  // In a cluster every node lists its own storages and each shared one again: keep one row
  // of a shared storage and name the node of the others. Only the local node's open a page.
  const multi = new Set(storages.data?.map((st) => st.node)).size > 1;
  const list = useMemo(() => (storages.data && multi ? clusterStorages(storages.data, node) : storages.data), [storages.data, multi, node]);
  const shown =
    list &&
    topStorages(list, limit, (st) => {
      const use = usageLevel(ratio(st.disk, st.maxdisk));
      const full = forecastLevel(findForecast(forecasts, st.node, st.storage));
      return use === "crit" || full === "crit" ? "crit" : use === "warn" || full === "warn" ? "warn" : "normal";
    });
  return (
    <Section title="Storage" to="/storage" toLabel="All storage">
      <Card pad="none">
        {!shown ? (
          storages.isError ? (
            <ErrorState error={storages.error} onRetry={() => void storages.refetch()} />
          ) : (
            <SkeletonMeters count={HOME_STORAGES + 1} />
          )
        ) : (
          <>
            <RootRow node={node} />
            {shown.map((st) => {
              const offline = st.status !== undefined && st.status !== "available";
              const elsewhere = multi && !st.shared && st.node !== node;
              const kind = [st.plugintype, multi ? (st.shared ? "shared" : st.node) : undefined, offline ? st.status : undefined].filter(Boolean).join(" · ");
              return (
                <StorageRow
                  key={st.id}
                  storage={st.storage}
                  kind={kind}
                  disk={st.disk}
                  maxdisk={st.maxdisk}
                  forecast={findForecast(forecasts, st.node, st.storage)}
                  link={!elsewhere}
                />
              );
            })}
          </>
        )}
      </Card>
    </Section>
  );
});

const CountTile = memo(function CountTile({ to, n, label, dot }: { to: string; n: number | undefined; label: string; dot?: "ok" | "off" }) {
  return (
    <Link to={to} className="pressable pressable-tile flex min-h-16 flex-col items-center justify-center gap-0.5 px-1 py-2.5">
      <span className="num text-22 font-semibold leading-7">{n ?? DASH}</span>
      <span className="flex items-center gap-1.5 text-xs text-fg-2">
        {dot && <StatusDot tone={dot} size={9} status={label} />}
        {label}
      </span>
    </Link>
  );
});

const ConsumerRow = memo(function ConsumerRow({ row }: { row: ConsumerRowData }) {
  return (
    <Link to={row.path} className="group pressable flex min-h-12 items-center gap-2.5 px-gutter py-2 desk:min-h-9 desk:py-1">
      <span className="w-6 shrink-0 font-mono text-2xs text-fg-3">{row.kind}</span>
      <span className="min-w-0 flex-1 truncate text-15 font-medium desk:text-14">{row.name}</span>
      <Meter value={row.value} label={row.name} className="w-16 shrink-0 desk:w-32" />
      <span className="num w-[68px] shrink-0 text-right text-sm">{row.text}</span>
      <ChevronRight size={16} className="-mr-1 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
    </Link>
  );
});

/** The count tiles: their own select, so a poll that moves only usage renders none of it. */
const GuestCountTiles = memo(function GuestCountTiles() {
  const counts = useResources(guestCounts).data;
  return (
    <Section title="Guests" to="/guests" toLabel="All guests">
      <Card pad="none" className="grid grid-cols-4 divide-x divide-y-0">
        <CountTile to="/guests?f=running" n={counts?.running} label="running" dot="ok" />
        <CountTile to="/guests?f=stopped" n={counts?.stopped} label="stopped" dot="off" />
        <CountTile to="/guests?f=qemu" n={counts?.qemu} label="VMs" />
        <CountTile to="/guests?f=lxc" n={counts?.lxc} label="CTs" />
      </Card>
    </Section>
  );
});

/** Top consumers: the selected rows are structurally shared, so only a row whose drawn
 *  numbers changed gets a new object and re-renders. */
const RANK_ITEMS = [
  { value: "cpu" as const, label: "CPU" },
  { value: "mem" as const, label: "Memory" },
];

const deskByCpu = (r: ClusterResource[]) => topConsumers(r, "cpu", DESK_CONSUMERS);
const deskByMem = (r: ClusterResource[]) => topConsumers(r, "mem", DESK_CONSUMERS);

const TopConsumers = memo(function TopConsumers() {
  const [by, setBy] = useState<"cpu" | "mem">("cpu");
  const desk = useDesk();
  const top = useResources(by === "cpu" ? (desk ? deskByCpu : topByCpu) : desk ? deskByMem : topByMem).data;

  return (
    <Section
      title="Top consumers"
      action={
        <Segmented
          label="Rank guests by"
          value={by}
          onChange={setBy}
          items={RANK_ITEMS}
        />
      }
    >
      <Card pad="none">
        {!top ? (
          <div className="divide-y divide-line">
            {Array.from({ length: desk ? DESK_CONSUMERS : 5 }, (_, i) => (
              <div key={i} className="flex h-12 items-center px-gutter desk:h-9">
                <Skeleton className="h-4 w-full" />
              </div>
            ))}
          </div>
        ) : top.length === 0 ? (
          <p className="px-gutter py-4 text-sm text-fg-2">No guest is running.</p>
        ) : (
          top.map((row) => <ConsumerRow key={row.id} row={row} />)
        )}
      </Card>
    </Section>
  );
});

const TaskLine = memo(function TaskLine({ t, now }: { t: PveTask; now: number }) {
  const running = isRunningTask(t);
  return (
    <Link to={`/tasks/${encodeURIComponent(t.upid)}`} className="pressable flex min-h-12 items-center gap-3 px-gutter py-2 desk:min-h-9 desk:py-1">
      {running ? (
        <LoaderCircle size={16} className="shrink-0 animate-spin text-accent" aria-label="running" />
      ) : (
        <CircleAlert size={16} className="shrink-0 text-err" aria-label="failed" />
      )}
      <span className="min-w-0 flex-1 desk:flex desk:items-baseline desk:gap-3">
        <span className="block truncate text-15 font-medium leading-snug desk:max-w-[60%] desk:shrink-0 desk:text-14">{describeTask(t.type, t.id)}</span>
        {!running && <span className="block truncate text-xs leading-snug text-err desk:min-w-0">{t.status}</span>}
      </span>
      <span className="num shrink-0 text-xs text-fg-2">
        {running ? "running" : formatRelative((t.endtime ?? t.starttime ?? 0) * 1000, now)}
      </span>
    </Link>
  );
});

const TaskSection = memo(function TaskSection() {
  // The shell's nav badge polls cluster/tasks (POLL_MS while a task runs, SLOW_POLL_MS otherwise).
  const tasks = useClusterTasks({ interval: false });
  const now = useNow(15_000);
  const work = tasks.data?.filter((t) => !isConsoleTask(t));
  const running = work?.filter(isRunningTask) ?? [];
  const failed = work?.filter(isFailedTask).slice(0, 3) ?? [];
  return (
    <Section title="Tasks" to="/tasks" toLabel="All tasks">
      <Card pad="none">
        {!tasks.data ? (
          tasks.isError ? (
            <ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} />
          ) : (
            <div className="px-gutter py-4">
              <Skeleton className="h-5 w-2/3" />
            </div>
          )
        ) : running.length + failed.length === 0 ? (
          <p className="px-gutter py-4 text-sm text-fg-2">Nothing running, no recent failures.</p>
        ) : (
          [...running, ...failed].map((t) => <TaskLine key={t.upid} t={t} now={now} />)
        )}
      </Card>
    </Section>
  );
});

const PageActions = () => (
  <div className="flex items-center desk:hidden">
    <AlertsButton />
    <IconButton label="Settings" icon={<SettingsIcon size={21} />} to="/settings" />
  </div>
);

/** "3 hosts · 1 down · 21 of 26 guests running". A phone's header has room for less: the
 *  host count goes first when a host is down (the cards show them all), then "guests". */
function HostsSubtitle({ line }: { line: HostsLine }) {
  return (
    <span className="num">
      <span className={line.down ? "max-sm:hidden" : undefined}>
        {line.hosts}
        {(line.down || line.running) && <Gap />}
      </span>
      {line.down}
      {line.down && line.running && <Gap />}
      {line.running && (
        <>
          {line.running} <span className="max-sm:hidden">guests </span>running
        </>
      )}
    </span>
  );
}

/** Every host at once: a card per host, the favourites and what needs attention. */
function AllHostsHome() {
  // Only the subtitle here: the sections subscribe to the overview themselves, so a poll that
  // changes data they do not show does not re-render this page (or its header links).
  const summary = useOverview({ select: hostsLine }).data;
  const desk = useDesk();
  return (
    <Page
      wide
      title="All hosts"
      subtitle={summary ? <HostsSubtitle line={summary} /> : "Checking hosts…"}
      leadingActions={desk ? undefined : <ApprovalsButton />}
      actions={<PageActions />}
      toolbar={<HostBar allHosts />}
    >
      <AllFavourites />
      <HostCards />
      <NeedsAttention />
    </Page>
  );
}

// With several hosts Home opens on "All hosts" (/); opening a host pushes /?view=host so
// Back returns to All hosts naturally. Only the chosen view is mounted, so the other one does not poll.
export default function Home() {
  const me = useSession();
  const [params] = useSearchParams();
  const several = (me?.hosts?.length ?? 0) > 1;
  const isHostView = !several || params.get("view") === "host";

  useEffect(() => {
    if (several) setHomeView(isHostView ? "host" : "all");
  }, [several, isHostView]);

  return isHostView ? <HostHome several={several} /> : <AllHostsHome />;
}

const answered = () => true;

/** Only the resources poll says whether this is a cluster, whose node rows come in above. */
function BelowNodes({ children }: { children: ReactNode }) {
  const q = useResources(answered, { notifyOnChangeProps: ["data", "isError"] });
  return <After ready={!!q.data || q.isError}>{children}</After>;
}

// HostHome re-renders when its header text changes. The sections subscribe to their own
// queries, so they are memoised to skip those re-renders.
function HostHome({ several }: { several: boolean }) {
  const node = useNodeName();
  // The header text only (version, uptime): samples in the same answer do not
  // re-render the page and its header actions.
  const status = useNodeStatus(node, nodeHeadline);
  const me = useSession();
  const selected = useHostId();
  const host = me ? currentHost(me, selected) : undefined;
  const hostId = host?.id;
  const hostName = host?.name;
  const s = status.data;
  const down = useHostDown();
  const desk = useDesk();
  return (
    <Page
      wide
      back={several ? "/" : false}
      inSidebar
      quickSearch
      title={
        <span className="flex min-w-0 items-center gap-2">
          <StatusDot tone={down || status.isError ? "err" : s ? "ok" : "off"} status={down ? "offline" : s ? "online" : "unknown"} />
          <span className="truncate">{hostName ?? "PocketPVE"}</span>
        </span>
      }
      subtitle={
        s ? (
          <span className="num">
            {node && node !== hostName ? <>{node}<Gap /></> : null}
            <span className={several ? "max-desk:hidden" : undefined}>PVE {s.version}<Gap /></span>up {s.uptime}
          </span>
        ) : down ? (
          "Not answering"
        ) : (
          "Connecting…"
        )
      }
      leadingActions={desk ? undefined : <ApprovalsButton />}
      actions={<PageActions />}
      toolbar={several ? <HostBar /> : undefined}
    >
      {down && <HostDown host={down.host} compact={down.cached} />}
      {/* With nothing to show, the block above is the whole screen. */}
      {(!down || down.cached) && (
        <>
          {desk ? (
            // The four numbers in a row, then two columns of about the same height.
            <>
              <Section>
                <NodeHealth node={node} />
              </Section>
              <div className="grid grid-cols-2 items-start gap-x-6">
                <div>
                  <HostFavourites />
                  <NodesSection />
                  <BelowNodes>
                    <StorageSection node={node} />
                    <BackupsHomeRow hostId={hostId} />
                  </BelowNodes>
                </div>
                <div>
                  <GuestCountTiles />
                  <TopConsumers />
                  <TaskSection />
                </div>
              </div>
            </>
          ) : (
            <>
              <HostFavourites />
              <div className="wide:grid wide:grid-cols-2 wide:items-start wide:gap-x-6">
                <div>
                  <Section>
                    <NodeHealth node={node} />
                  </Section>
                  <NodesSection />
                  <BelowNodes>
                    <StorageSection node={node} />
                    <BackupsHomeRow hostId={hostId} />
                  </BelowNodes>
                </div>
                <div>
                  <GuestCountTiles />
                  <TopConsumers />
                  <TaskSection />
                </div>
              </div>
            </>
          )}
        </>
      )}
    </Page>
  );
}
