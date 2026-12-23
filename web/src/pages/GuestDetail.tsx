import { Copy, Ellipsis, Lock, SearchX, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { FavouriteButton } from "../components/FavouriteStar.tsx";
import { GuestActionSheet } from "../components/GuestActionSheet.tsx";
import { BackupsTab } from "../components/guest/BackupsTab.tsx";
import { CloneSheet } from "../components/guest/CloneSheet.tsx";
import { ConfigTab } from "../components/guest/ConfigTab.tsx";
import { FirewallTab } from "../components/guest/FirewallTab.tsx";
import { MetricsTab, TIMEFRAMES } from "../components/guest/MetricsTab.tsx";
import { SnapshotsTab } from "../components/guest/SnapshotsTab.tsx";
import { SummaryTab } from "../components/guest/SummaryTab.tsx";
import { TasksTab } from "../components/guest/TasksTab.tsx";
import { haTone } from "../lib/cluster.ts";
import { formatUptime } from "../lib/format.ts";
import { useGuestSnapshots, useGuestStatus } from "../lib/guest-queries.ts";
import type { GuestRef } from "../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning, parseTags } from "../lib/guests.ts";
import type { GuestResource, GuestType } from "../lib/pve-types.ts";
import { mutationBlock, useGuest, useGuests, useSession } from "../lib/queries.ts";
import type { RrdTimeframe } from "../lib/queries.ts";
import { Button, Card, EmptyState, ErrorState, IconButton, Page, SkeletonRows, StatusBadge, StatusDot, Tabs, TagList } from "../components/ui/index.ts";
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

/** Status, protection, lock and tags: the identity strip shown above every tab. */
function Badges({ g, status, isProtected }: { g: GuestResource; status: string; isProtected: boolean }) {
  const tags = parseTags(g.tags);
  const tagStyle = useTagStyle();
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {g.template ? <StatusBadge tone="accent" label="Template" /> : <StatusBadge status={status} />}
      {isProtected && (
        <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-accent-soft px-2 text-xs font-medium text-accent">
          <ShieldCheck size={13} aria-hidden />
          protected
        </span>
      )}
      {g.lock && (
        <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-warn-soft px-2 text-xs font-medium text-warn">
          <Lock size={12} aria-hidden />
          locked: {g.lock}
        </span>
      )}
      {g.hastate && <StatusBadge tone={haTone(g.hastate)} label={`HA ${g.hastate}`} />}
      <TagList tags={tags} tagStyle={tagStyle} inline />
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

  // The tab strip scrolls sideways on a phone: keep the active tab in view.
  useEffect(() => {
    document.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [tab]);

  const status = useGuestStatus(gref).data;
  const snapshots = useGuestSnapshots(gref).data;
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
      title={
        <span className="flex items-center gap-2">
          <StatusDot status={g.template ? "stopped" : shownStatus} />
          <span className="truncate">{guestName(g)}</span>
          {isProtected && <ShieldCheck size={16} className="shrink-0 text-accent" aria-label="protected" />}
          {g.lock && <Lock size={14} className="shrink-0 text-warn" aria-label={`locked: ${g.lock}`} />}
        </span>
      }
      subtitle={
        <span className="num">
          {kind.long} {g.vmid} {"·"} {g.node}
          {isRunning(g) && g.uptime ? ` · up ${formatUptime(g.uptime)}` : ""}
        </span>
      }
      actions={
        g.template ? (
          <Button size="sm" variant="secondary" className="mr-2" icon={<Copy size={16} aria-hidden />} disabled={!!mutationBlock(me, undefined, "clone-source")} onClick={() => setCloning(true)}>
            Clone
          </Button>
        ) : (
          <>
            <FavouriteButton guest={g} />
            <IconButton label="Power actions" icon={<Ellipsis size={22} />} onClick={() => setSheet(true)} />
          </>
        )
      }
      toolbar={
        <Tabs
          label="Guest sections"
          items={TABS.map((t) => (t.value === "snapshots" && snapCount ? { ...t, count: snapCount } : t))}
          value={tab}
          onChange={setTab}
        />
      }
    >
      <Badges g={g} status={shownStatus} isProtected={isProtected} />
      <div role="tabpanel" aria-label={TABS.find((t) => t.value === tab)?.label}>
        {tab === "summary" && <SummaryTab {...tabProps} />}
        {tab === "metrics" && <MetricsTab {...tabProps} timeframe={timeframe} onTimeframe={(t) => setParam("tf", t, "hour")} />}
        {tab === "config" && <ConfigTab {...tabProps} />}
        {tab === "firewall" && <FirewallTab {...tabProps} />}
        {tab === "snapshots" && <SnapshotsTab {...tabProps} />}
        {tab === "backups" && <BackupsTab {...tabProps} />}
        {tab === "tasks" && <TasksTab {...tabProps} />}
      </div>
      {/* Room to scroll the last rows clear of the task pill that floats above the nav. */}
      <div className="h-14" aria-hidden />
      <GuestActionSheet guest={sheet ? g : undefined} onClose={() => setSheet(false)} hideDetails />
      <CloneSheet guest={cloning ? g : undefined} onClose={() => setCloning(false)} />
    </Page>
  );
}

export default function GuestDetail() {
  const { type, vmid } = useParams();
  const id = Number(vmid);
  const valid = isGuestType(type) && Number.isInteger(id) && id > 0;
  const guests = useGuests();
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

  const label = isGuestType(type) ? `${GUEST_KIND[type].short} ${vmid ?? ""}` : "Guest";
  return (
    <Page back="/guests" title={label}>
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
          <Card pad="none">
            <SkeletonRows count={5} />
          </Card>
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
