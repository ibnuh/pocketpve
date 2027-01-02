import {
  Archive,
  Bell,
  Boxes,
  Database,
  Gauge,
  Hand,
  History,
  LayoutGrid,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Server,
  Settings,
  Star,
} from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { usePendingApprovals } from "../lib/agents.ts";
import { useOpenAlertCount } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";
import { favouriteKey, useFavourites } from "../lib/favourites.ts";
import { GUEST_KIND, guestName, guestPath } from "../lib/guests.ts";
import { currentHost, useHostId } from "../lib/host.ts";
import { useDesk } from "../lib/media.ts";
import { hostBriefs, setHomeView, useOverview } from "../lib/overview.ts";
import { openRowMenu } from "../lib/row-keys.ts";
import { isGuest, isNode } from "../lib/pve-types.ts";
import type { ClusterResource, GuestResource } from "../lib/pve-types.ts";
import { SLOW_POLL_MS, useResources, useSession } from "../lib/queries.ts";
import { warmHost } from "../lib/warm-host.ts";
import { SidebarFrame, useRunningTaskCount } from "./BottomNav.tsx";
import { HostAlertCount, HostSwitcher, MAX_INLINE_HOSTS, hostTone, useAllHostsView, useHosts } from "./HostSwitcher.tsx";
import { RowMenu, SidebarGuests } from "./SidebarGuests.tsx";
import { StatusDot } from "./ui/index.ts";

type Tone = "accent" | "warn" | "err";
const BADGE: Record<Tone, string> = { accent: "bg-accent text-accent-fg", warn: "bg-warn text-surface", err: "bg-err-solid text-white" };

const COMPACT_KEY = "pp-sidebar-compact";
const MAX_SIDEBAR_FAVS = 6;

const nodeStates = (d: ClusterResource[]) => d.filter(isNode).map((n) => ({ node: n.node, status: n.status }));
const favGuest = (g: GuestResource | undefined) => (g ? { id: g.id, type: g.type, vmid: g.vmid, name: g.name, status: g.status } : null);

function readCompact(): boolean {
  try {
    return window.localStorage.getItem(COMPACT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCompact(compact: boolean): void {
  try {
    if (compact) window.localStorage.setItem(COMPACT_KEY, "1");
    else window.localStorage.removeItem(COMPACT_KEY);
  } catch {
    /* private mode or storage disabled */
  }
}

function Item({
  to,
  label,
  icon,
  end,
  active,
  onClick,
  count,
  tone = "accent",
  what,
  compact,
}: {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
  /** Set for links that differ only in their query (the two views on "/"); else NavLink decides. */
  active?: boolean | undefined;
  onClick?: (() => void) | undefined;
  count?: number;
  tone?: Tone;
  what?: string;
  compact: boolean;
}) {
  const className = (on: boolean) =>
    cx(
      "relative flex h-9 dense:h-8 items-center rounded-control text-14 font-medium transition-colors",
      compact ? "justify-center px-0" : "gap-3 px-2.5",
      on ? "bg-accent-soft text-accent" : "text-fg-2 hover:bg-surface-2 hover:text-fg",
    );
  const props = {
    to,
    onClick,
    title: compact ? label : undefined,
    "aria-label": compact ? (count ? `${label}, ${count} ${what}` : label) : undefined,
  };
  const content = (
    <>
        {icon}
        {!compact && <span className="min-w-0 flex-1 truncate">{label}</span>}
        {!!count &&
          (compact ? (
            <span
              className={cx("num absolute right-1.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-10 font-bold", BADGE[tone])}
              aria-hidden
            >
              {count}
            </span>
          ) : (
            <span className={cx("num flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-11 font-bold", BADGE[tone])} aria-label={`${count} ${what}`}>
              {count}
            </span>
          ))}
    </>
  );
  return (
    <li>
      {active === undefined ? (
        <NavLink {...props} end={end ?? false} className={({ isActive }) => className(isActive)}>
          {content}
        </NavLink>
      ) : (
        // NavLink compares paths only, so it would call both "/" and "/?view=host" the current page.
        <Link {...props} aria-current={active ? "page" : undefined} className={className(active)}>
          {content}
        </Link>
      )}
    </li>
  );
}

/** The labelled navigation at the `desk:` breakpoint, in place of the tab bar / icon rail
 *  (BottomNav). Loaded on demand, so a phone never downloads it. */
export default function Sidebar({ onSearch, searchKey }: { onSearch: () => void; searchKey: string }) {
  const [compact, setCompact] = useState(readCompact);
  const desk = useDesk();
  const me = useSession();
  const hostId = useHostId();
  const { hosts, choose } = useHosts();
  const several = hosts.length > 1;
  // The hosts are listed below, so the header needs no host menu. Collapsed there is no list.
  const listed = several && !compact && hosts.length <= MAX_INLINE_HOSTS;
  const allHome = useAllHostsView();
  const onHostHome = useLocation().pathname === "/" && !allHome;
  const running = useRunningTaskCount();
  const alerts = useOpenAlertCount();
  const approvals = usePendingApprovals();
  const favourites = useFavourites();
  const host = me ? currentHost(me, hostId) : undefined;
  const hostFavs = useMemo(() => favourites.filter((f) => f.host === host?.id).slice(0, MAX_SIDEBAR_FAVS), [favourites, host?.id]);
  // No interval: the screens and TaskDock already poll this query. Only what is drawn, so that
  // a poll which moves usage renders nothing here.
  const resources = useResources(nodeStates, { interval: false });
  const favGuests = useResources(
    useCallback((d: ClusterResource[]) => hostFavs.map((f) => d.find((r): r is GuestResource => isGuest(r) && r.type === f.type && r.vmid === f.vmid)).map(favGuest), [hostFavs]),
    { interval: false },
  ).data;
  const overview = useOverview({ enabled: several, interval: SLOW_POLL_MS, select: hostBriefs }).data;
  const overviewById = new Map((overview ?? []).map((h) => [h.id, h]));

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (compact && desk) root.style.setProperty("--rail", "5rem");
    else root.style.removeProperty("--rail");
    return () => {
      root.style.removeProperty("--rail");
    };
  }, [compact, desk]);

  // The menu of a favourite; the list of all guests has its own.
  const [menu, setMenu] = useState<string>();
  const [asked, setAsked] = useState(false);

  const toggleCompact = () => {
    setCompact((prev) => {
      const next = !prev;
      writeCompact(next);
      return next;
    });
  };

  const nodes = resources.data ?? [];
  const activeNode = (me?.node ? nodes.find((n) => n.node === me.node) : undefined) ?? nodes[0];
  const liveTone = resources.isError || activeNode?.status === "offline" ? "err" : activeNode?.status === "online" || resources.data ? "ok" : "off";
  const liveStatus = liveTone === "ok" ? "online" : liveTone === "err" ? "offline" : "connecting";

  return (
    <SidebarFrame>
      <div className={cx("flex h-header shrink-0 items-center", compact ? "justify-center px-2" : "gap-2.5 px-4 text-15 font-semibold")}>
        {compact ? (
          <HostSwitcher
            compact
            leading={
              <span className="relative block shrink-0">
                <img src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" width={28} height={28} className="rounded-[7px]" />
                <span className="absolute -bottom-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-surface">
                  <StatusDot tone={liveTone} status={liveStatus} size={8} />
                </span>
              </span>
            }
          />
        ) : (
          <>
            <img src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" width={28} height={28} className="shrink-0 rounded-[7px]" />
            {listed ? <span className="truncate">PocketPVE</span> : <HostSwitcher leading={<StatusDot tone={liveTone} status={liveStatus} size={9} />} />}
          </>
        )}
      </div>
      <button
        type="button"
        onClick={onSearch}
        title={compact ? `Go to or run (${searchKey})` : undefined}
        aria-label="Go to or run"
        aria-haspopup="dialog"
        className={cx(
          "pressable mx-2.5 mb-3 flex h-9 shrink-0 items-center rounded-control border border-line bg-surface text-14 text-fg-2 hover:bg-surface-2 hover:text-fg",
          compact ? "justify-center px-0" : "gap-3 px-2.5",
        )}
      >
        <Search size={18} aria-hidden />
        {!compact && (
          <>
            <span className="min-w-0 flex-1 truncate text-left">Go to or run...</span>
            <kbd className="hidden rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4 text-fg-3 pointer-fine:block" aria-hidden>
              {searchKey}
            </kbd>
          </>
        )}
      </button>
      {/* The links and, under them, the guests. Approvals and Settings stay below, outside what scrolls. */}
      {/* The scrollbar's room is kept and comes out of the right padding: the links stay as wide
          and as central when the guests arrive and it appears. */}
      <div className="@container flex min-h-0 flex-1 flex-col">
      <div data-sidebar-scroll className="min-h-0 flex-1 overflow-y-auto pl-2.5 pb-1 [scrollbar-gutter:stable]">
      <div className="pr-scroll-2.5">
      <nav aria-label="Main">
        {several && (
          <ul className="mb-3 space-y-0.5 border-b border-line pb-3" aria-label="Hosts">
            <Item
              to="/"
              end
              active={allHome}
              onClick={() => setHomeView("all")}
              label="All hosts"
              icon={<LayoutGrid size={18} aria-hidden />}
              compact={compact}
            />
            {listed &&
              hosts.map((h) => {
                const selected = !allHome && h.id === host?.id;
                const summary = overviewById.get(h.id);
                return (
                  <li key={h.id}>
                    <button
                      type="button"
                      onPointerDown={() => void warmHost(h.id)}
                      onClick={() => choose(h.id)}
                      aria-current={selected ? "true" : undefined}
                      className={cx(
                        "flex h-9 dense:h-8 w-full items-center gap-3 rounded-control px-2.5 text-left text-14 font-medium transition-colors",
                        selected ? "bg-surface-3 text-fg" : "text-fg-2 hover:bg-surface-2 hover:text-fg",
                      )}
                    >
                      <span aria-hidden className="flex w-[18px] justify-center">
                        <StatusDot tone={hostTone(summary, h.id === host?.id ? liveTone : "off")} size={9} />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{h.name}</span>
                      {summary && !summary.ok && <span className="sr-only">, down</span>}
                      <HostAlertCount summary={summary} />
                    </button>
                  </li>
                );
              })}
          </ul>
        )}
        {/* What these links show depends on the host, so the group carries its name. */}
        {listed && host && <h2 className="mb-1 truncate px-2.5 text-xs font-medium text-fg-3">On {host.name}</h2>}
        <ul className="space-y-0.5">
          <Item
            to={several ? "/?view=host" : "/"}
            end
            active={several ? onHostHome : undefined}
            onClick={several ? () => setHomeView("host") : undefined}
            label={several ? "Overview" : "Home"}
            icon={<Gauge size={18} aria-hidden />}
            compact={compact}
          />
          <Item to="/guests" label="Guests" icon={<Boxes size={18} aria-hidden />} compact={compact} />
          <Item to="/storage" label="Storage" icon={<Database size={18} aria-hidden />} compact={compact} />
          <Item to="/backups" label="Backups" icon={<Archive size={18} aria-hidden />} compact={compact} />
          <Item to="/node" label="Node" icon={<Server size={18} aria-hidden />} compact={compact} />
          <Item to="/tasks" label="Tasks" icon={<ListChecks size={18} aria-hidden />} count={running} what="running" compact={compact} />
        </ul>
        <ul className="mt-3 space-y-0.5 border-t border-line pt-3">
          <Item
            to="/alerts"
            label="Alerts"
            icon={<Bell size={18} aria-hidden />}
            count={alerts.count}
            tone={alerts.critical ? "err" : "warn"}
            what="open"
            compact={compact}
          />
          <Item to="/activity" label="Activity" icon={<History size={18} aria-hidden />} compact={compact} />
        </ul>
        {hostFavs.length > 0 && (
          <div className="mt-3 border-t border-line pt-3">
            {!compact && (
              <div className="mb-1 flex items-center gap-1.5 px-2.5 text-xs font-medium text-fg-3">
                <Star size={11} aria-hidden />
                <span>Favourites</span>
              </div>
            )}
            <ul className="space-y-0.5" aria-label="Favourites">
              {hostFavs.map((fav) => {
                const live = favGuests?.find((g) => g?.type === fav.type && g.vmid === fav.vmid) ?? undefined;
                const label = guestName(live ?? { type: fav.type, vmid: fav.vmid });
                const status = live?.status ?? "unknown";
                return (
                  <li key={favouriteKey(fav)}>
                    <NavLink
                      to={guestPath(fav)}
                      onContextMenu={
                        live &&
                        ((e) =>
                          openRowMenu(e, () => {
                            setAsked(true);
                            setMenu(live.id);
                          }))
                      }
                      title={compact ? `${label} (${status})` : undefined}
                      aria-label={compact ? `${label}, ${status}` : undefined}
                      className={({ isActive }) =>
                        cx(
                          "flex h-9 dense:h-8 items-center rounded-control text-14 font-medium transition-colors",
                          compact ? "justify-center px-0" : "gap-2.5 px-2.5",
                          isActive ? "bg-accent-soft text-accent" : "text-fg-2 hover:bg-surface-2 hover:text-fg",
                        )
                      }
                    >
                      <StatusDot status={status} size={10} />
                      {!compact && (
                        <>
                          <span className="min-w-0 flex-1 truncate">{label}</span>
                          <span className="num shrink-0 font-mono text-11 text-fg-3">{fav.vmid}</span>
                        </>
                      )}
                    </NavLink>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </nav>
      {!compact && <SidebarGuests />}
      </div>
      </div>
      </div>
      {/* Outside what scrolls: it comes and goes with the requests, and takes its room from the
          bottom of the list, so nothing moves. A list of its own, so that Settings' does not. */}
      {approvals > 0 && (
        <ul className="shrink-0 px-2.5 pt-2">
          <Item to="/approvals" label="Approvals" icon={<Hand size={18} aria-hidden />} count={approvals} tone="warn" what="waiting" compact={compact} />
        </ul>
      )}
      <ul className="shrink-0 space-y-0.5 px-2.5 pb-3 pt-2">
        <Item to="/settings" label="Settings" icon={<Settings size={18} aria-hidden />} compact={compact} />
        <li>
          <button
            type="button"
            onClick={toggleCompact}
            title={compact ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!compact}
            className={cx(
              "flex h-9 w-full items-center rounded-control text-14 font-medium text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg",
              compact ? "justify-center px-0" : "gap-3 px-2.5",
            )}
          >
            {compact ? <PanelLeftOpen size={18} aria-hidden /> : <PanelLeftClose size={18} aria-hidden />}
            {!compact && <span className="min-w-0 flex-1 truncate text-left">Collapse</span>}
          </button>
        </li>
      </ul>
      {asked && <RowMenu id={menu} onClose={() => setMenu(undefined)} />}
    </SidebarFrame>
  );
}
