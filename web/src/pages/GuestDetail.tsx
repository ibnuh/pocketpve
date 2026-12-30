import { Copy, Ellipsis, Lock, PowerOff, SearchX, Server, ShieldCheck } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { FavouriteButton } from "../components/FavouriteStar.tsx";
import { GuestActionSheet } from "../components/GuestActionSheet.tsx";
import { BackupsTab } from "../components/guest/BackupsTab.tsx";
import { CloneSheet } from "../components/guest/CloneSheet.tsx";
import { ConfigTab } from "../components/guest/ConfigTab.tsx";
import { FirewallTab } from "../components/guest/FirewallTab.tsx";
import { GuestSwitcher } from "../components/guest/GuestSwitcher.tsx";
import { PowerToolbar } from "../components/guest/PowerPanel.tsx";
import { MetricsTab } from "../components/guest/MetricsTab.tsx";
import { TIMEFRAMES } from "../components/node/timeframes.ts";
import { SnapshotsTab } from "../components/guest/SnapshotsTab.tsx";
import { SummaryTab } from "../components/guest/SummaryTab.tsx";
import { mainAddress, normaliseInterfaces } from "../components/guest/parse.ts";
import { copyText, useGuestAddresses } from "../components/guest/shared.tsx";
import { TasksTab } from "../components/guest/TasksTab.tsx";
import { useDesk } from "../lib/media.ts";
import { haTone, nodeQuery } from "../lib/cluster.ts";
import { useIsCluster, useLocalNode } from "../lib/cluster-queries.ts";
import { cx } from "../lib/cx.ts";
import { formatUptime } from "../lib/format.ts";
import type { PageReads, Reads } from "../lib/ahead.ts";
import { readNow } from "../lib/ahead.ts";
import { firewallReads } from "../lib/firewall-queries.ts";
import { guestReads, useGuestSnapshots, useGuestStatus } from "../lib/guest-queries.ts";
import type { GuestRef } from "../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning, parseTags } from "../lib/guests.ts";
import { isGuest } from "../lib/pve-types.ts";
import type { ClusterResource, GuestResource, GuestType } from "../lib/pve-types.ts";
import { mutationBlock, qk, queryClient, useGuest, useGuests, useNodeOffline, useSession } from "../lib/queries.ts";
import type { RrdTimeframe } from "../lib/queries.ts";
import { Button, Card, EmptyState, ErrorState, Gap, IconButton, Page, Skeleton, SkeletonRows, StatusBadge, StatusDot, Tabs, TagList } from "../components/ui/index.ts";
import { useTagStyle } from "../lib/tag-colors.ts";

type Tab = "summary" | "metrics" | "config" | "firewall" | "snapshots" | "backups" | "tasks";
const TABS: { value: Tab; label: string }[] = [
  { value: "summary", label: "Summary" },
  { value: "metrics", label: "Metrics" },
  { value: "config", label: "Config" },
  { value: "firewall", label: "Firewall" },
  { value: "snapshots", label: "Snapshots" },
  { value: "backups", label: "Backups" },
  { value: "tasks", label: "Tasks" },
];
const isTab = (v: string | null): v is Tab => TABS.some((t) => t.value === v);
const isTimeframe = (v: string | null): v is RrdTimeframe => TIMEFRAMES.some((t) => t.value === v);
const isGuestType = (v: string | undefined): v is GuestType => v === "qemu" || v === "lxc";

const tabReads = (g: GuestResource, tab: string): Reads => {
  const gref: GuestRef = { node: g.node, type: g.type, vmid: g.vmid };
  return [...guestReads(gref, tab, isRunning(g)), ...(tab === "firewall" ? firewallReads({ kind: "guest", g: gref }) : [])];
};

export const reads: PageReads = ({ params, search }) => {
  const g = queryClient.getQueryData<ClusterResource[]>(qk.resources)?.find((r) => isGuest(r) && r.type === params.type && String(r.vmid) === params.vmid);
  return g && isGuest(g) ? tabReads(g, search.get("tab") ?? "summary") : [];
};

const CHIP =
  "pressable tap-area inline-flex h-6 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 font-mono text-xs text-fg-2 hover:border-line-strong hover:text-fg";

/** Concise inline metadata bar: main address (tap to copy), node jump in a cluster,
 *  template/lock/HA badges, and tags. Status and protection already live in the header. */
function MetadataBar({ g, gref }: { g: GuestResource; gref: GuestRef }) {
  const local = useLocalNode();
  const cluster = useIsCluster();
  const tagStyle = useTagStyle();
  const { paused, wantIps, ifQ, pending } = useGuestAddresses(g, gref);
  const address = wantIps ? mainAddress(normaliseInterfaces(ifQ.data)) : undefined;
  // Some setups tag a guest with its address, which the chip already shows.
  const tags = parseTags(g.tags).filter((t) => t !== address);
  // A running guest always has something here, so that the address does not push the page down
  // when it arrives.
  const up = isRunning(g) && !paused;
  if (!up && !cluster && !g.template && !g.lock && !g.hastate && tags.length === 0) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {address && (
        <button type="button" onClick={() => void copyText(address)} aria-label={`Copy IP address ${address}`} className={cx(CHIP, "num max-w-full")}>
          <span className="truncate">{address}</span>
          <Copy size={12} className="shrink-0 text-fg-3" aria-hidden />
        </button>
      )}
      {up &&
        !address &&
        (pending ? (
          <Skeleton className="h-6 w-32 rounded-full" />
        ) : (
          <span className="inline-flex h-6 items-center px-1 text-xs text-fg-3">{ifQ.data !== undefined ? "No IP address" : "IP address unknown"}</span>
        ))}
      {cluster && (
        <Link to={`/node${nodeQuery(g.node, local)}`} className={CHIP}>
          <Server size={12} className="shrink-0 text-fg-3" aria-hidden />
          <span>{g.node}</span>
        </Link>
      )}
      {!!g.template && <StatusBadge tone="accent" label="Template" />}
      {g.lock && (
        <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-warn-soft px-2 text-xs font-medium text-warn">
          <Lock size={12} aria-hidden />
          locked: {g.lock}
        </span>
      )}
      {g.hastate && <StatusBadge tone={haTone(g.hastate)} label={`HA ${g.hastate}`} />}
      {tags.length > 0 && <TagList tags={tags} tagStyle={tagStyle} inline />}
    </div>
  );
}

/** Layout-matched loading placeholder: metadata pill, action bar, 2x2 stat grid, and details card. */
function GuestDetailSkeleton() {
  const desk = useDesk();
  return (
    <div>
      <Skeleton className="mb-4 h-6 w-28 rounded-full" />
      <div className="space-y-5 desk:grid desk:grid-cols-[minmax(0,1fr)_23rem] desk:items-start desk:gap-x-6 desk:space-y-0">
        {desk ? (
          <Card pad="none" className="order-2">
            <SkeletonRows count={2} />
          </Card>
        ) : (
          <div className="space-y-2.5">
            <Skeleton className="h-13 w-full rounded-control" />
            <div className="grid grid-cols-3 gap-2">
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
            </div>
          </div>
        )}
        <div className="space-y-5 desk:order-1">
          <div className="grid grid-cols-2 gap-2.5">
            <Skeleton className="h-[130px] rounded-card" />
            <Skeleton className="h-[130px] rounded-card" />
            <Skeleton className="h-[114px] rounded-card" />
            <Skeleton className="h-[114px] rounded-card" />
          </div>
          <Card pad="none">
            <SkeletonRows count={4} />
          </Card>
        </div>
      </div>
    </div>
  );
}

function Body({ g, gref }: { g: GuestResource; gref: GuestRef }) {
  const me = useSession();
  const [params, setParams] = useSearchParams();
  const [sheet, setSheet] = useState(false);
  const [cloning, setCloning] = useState(false);
  const tabParam = params.get("tab");
  const tab: Tab = isTab(tabParam) ? tabParam : "summary";
  const tfParam = params.get("tf");
  const timeframe: RrdTimeframe = isTimeframe(tfParam) ? tfParam : "hour";

  // Tab and timeframe live in the URL (deep-linkable, survive back) without piling up
  // history entries.
  const setParam = useCallback(
    (key: string, value: string, fallback: string) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === fallback) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true, preventScrollReset: true },
      );
    },
    [setParams],
  );
  const setTab = (t: Tab) => {
    setParam("tab", t, "summary");
    window.scrollTo({ top: 0 });
  };

  const desk = useDesk();
  const offline = useNodeOffline(g.node);
  const status = useGuestStatus(offline ? undefined : gref).data;
  const snapshots = useGuestSnapshots(offline ? undefined : gref).data;
  const snapCount = snapshots?.filter((s) => s.name !== "current").length;
  const kind = GUEST_KIND[g.type];
  const isProtected = !!me?.protectedVmids.includes(g.vmid);
  const block = mutationBlock(me, g.vmid);
  const paused = g.type === "qemu" && status?.qmpstatus === "paused";
  const shownStatus = paused ? "paused" : (g.status ?? "unknown");
  const tabProps = { g, gref, block };

  return (
    <Page
      desk
      back="/guests"
      parent={{ label: "Guests", to: "/guests" }}
      title={
        <span className="flex items-center gap-2">
          <StatusDot status={g.template ? "stopped" : shownStatus} />
          <span className="truncate">{guestName(g)}</span>
          {desk && <GuestSwitcher g={g} />}
          {isProtected && (
            <span title="Protected guest" className="inline-flex shrink-0 text-accent">
              <ShieldCheck size={16} aria-label="protected" />
            </span>
          )}
        </span>
      }
      subtitle={
        <span className="num">
          {kind.short} {g.vmid}
          {/* The dot says running; the word stays for screen readers. */}
          {!g.template && shownStatus === "running" ? " " : <Gap />}
          <span className={!g.template && shownStatus === "running" ? "sr-only" : undefined}>{g.template ? "template" : shownStatus}</span>
          {isRunning(g) && g.uptime ? <><Gap />up {formatUptime(g.uptime)}</> : null}
        </span>
      }
      actions={
        offline ? (
          !g.template && <FavouriteButton guest={g} />
        ) : g.template ? (
          <Button size="sm" variant="secondary" className="mr-2" icon={<Copy size={16} aria-hidden />} disabled={!!mutationBlock(me, undefined, "clone-source")} onClick={() => setCloning(true)}>
            Clone
          </Button>
        ) : (
          <>
            {desk && <PowerToolbar g={g} gref={gref} paused={paused} block={block} />}
            <FavouriteButton guest={g} />
            <IconButton label="Power actions" icon={<Ellipsis size={22} />} onClick={() => setSheet(true)} />
          </>
        )
      }
      toolbar={
        !offline && <Tabs
          label="Guest sections"
          items={TABS.map((t) => (t.value === "snapshots" && snapCount ? { ...t, count: snapCount } : t))}
          value={tab}
          onChange={setTab}
          onPress={(t) => readNow(tabReads(g, t))}
        />
      }
    >
      <MetadataBar g={g} gref={gref} />
      {offline ? (
        <EmptyState icon={<PowerOff size={22} aria-hidden />} title={`${g.node} is offline`} description="This guest cannot be read or controlled until the node is back." />
      ) : (
        <div role="tabpanel" aria-label={TABS.find((t) => t.value === tab)?.label}>
          {tab === "summary" && <SummaryTab {...tabProps} />}
          {tab === "metrics" && <MetricsTab {...tabProps} timeframe={timeframe} onTimeframe={(t) => setParam("tf", t, "hour")} />}
          {tab === "config" && <ConfigTab {...tabProps} />}
          {tab === "firewall" && <FirewallTab {...tabProps} />}
          {tab === "snapshots" && <SnapshotsTab {...tabProps} />}
          {tab === "backups" && <BackupsTab {...tabProps} />}
          {tab === "tasks" && <TasksTab {...tabProps} />}
        </div>
      )}
      {/* Room to scroll the last rows clear of the task pill that floats above the nav. */}
      <div className="h-14" aria-hidden />
      <GuestActionSheet guest={sheet ? g : undefined} onClose={() => setSheet(false)} hideDetails />
      <CloneSheet guest={cloning ? g : undefined} onClose={() => setCloning(false)} />
    </Page>
  );
}

/** No such guest in the list (yet). Apart from the screen, so that the list's loading and error
 *  state is only followed while it decides what is shown. */
function NoGuest({ type, vmid, valid }: { type: string | undefined; vmid: string | undefined; valid: boolean }) {
  const guests = useGuests();
  const label = isGuestType(type) ? `${GUEST_KIND[type].short} ${vmid ?? ""}` : "Guest";
  return (
    <Page desk back="/guests" parent={{ label: "Guests", to: "/guests" }} title={label}>
      {!valid ? (
        <EmptyState
          icon={<SearchX size={22} aria-hidden />}
          title="Not a guest address"
          description="This link does not point to a virtual machine or a container."
          action={<Button to="/guests">All guests</Button>}
        />
      ) : !guests.data ? (
        guests.isError ? (
          <ErrorState error={guests.error} onRetry={() => void guests.refetch()} retrying={guests.isFetching} />
        ) : (
          <GuestDetailSkeleton />
        )
      ) : (
        <EmptyState
          icon={<SearchX size={22} aria-hidden />}
          title={`${label} does not exist`}
          description="It may have been deleted, or the link is wrong. Nothing with this ID is on the host."
          action={<Button to="/guests">All guests</Button>}
        />
      )}
    </Page>
  );
}

export default function GuestDetail() {
  const { type, vmid } = useParams();
  const id = Number(vmid);
  const valid = isGuestType(type) && Number.isInteger(id) && id > 0;
  const listed = useGuest(valid ? type : undefined, valid ? id : undefined);
  const gref = useMemo<GuestRef | undefined>(
    () => (listed ? { node: listed.node, type: listed.type, vmid: listed.vmid } : undefined),
    [listed?.node, listed?.type, listed?.vmid],
  );
  // cluster/resources lags up to ~10 s behind a power action; status/current does not, and it
  // is refetched when a task ends. Prefer its state so the buttons match the guest right away.
  const live = useGuestStatus(gref).data;
  const g = useMemo(
    () =>
      listed && live?.status
        ? { ...listed, status: live.status, uptime: live.uptime ?? listed.uptime }
        : listed,
    [listed, live?.status, live?.uptime],
  );

  if (g && gref) return <Body key={g.id} g={g} gref={gref} />;

  return <NoGuest type={type} vmid={vmid} valid={valid} />;
}
