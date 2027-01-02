import { Check, ChevronDown, LayoutGrid, Server } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { cx } from "../lib/cx.ts";
import { currentHost, useHostId } from "../lib/host.ts";
import { hostBriefs, setHomeView, useOverview, type HostBrief } from "../lib/overview.ts";
import type { Tone } from "../lib/guests.ts";
import type { HostInfo } from "../lib/pve-types.ts";
import { POLL_MS, SLOW_POLL_MS, useSession } from "../lib/queries.ts";
import { switchHost } from "../lib/switch-host.ts";
import { warmHost } from "../lib/warm-host.ts";
import { useHostOnline, useWake } from "../lib/wake.ts";
import { readAlertCounts, writeAlertCounts } from "../lib/alert-memory.ts";
import { BottomSheet, SheetAction } from "./ui/BottomSheet.tsx";
import { Card } from "./ui/Card.tsx";
import { ListRow } from "./ui/ListRow.tsx";
import { StatusDot } from "./ui/Status.tsx";
import { WakeHostButton } from "./WakeHostButton.tsx";
import { Meta } from "./ui/Meta.tsx";

/** Top-level sections that exist on every host: switching hosts stays right here. */
const SECTION_ROUTES = new Set(["/", "/guests", "/storage", "/backups", "/tasks", "/node", "/alerts", "/activity", "/settings", "/approvals"]);

/** Up to this many hosts are listed one by one (Home strip, sidebar); above it, in a sheet. */
export const MAX_INLINE_HOSTS = 6;

/** Where to land after switching hosts from `pathname`, or undefined to stay put. */
function hostSwitchTarget(pathname: string): string | undefined {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (SECTION_ROUTES.has(path)) return undefined;
  if (path.startsWith("/guests/")) return "/guests";
  if (path.startsWith("/storage/")) return "/storage";
  if (path.startsWith("/tasks/")) return "/tasks";
  return "/";
}

/** The server's hosts and the selected one; `hosts` is empty when there is only one. */
export function useHosts(): {
  hosts: HostInfo[];
  all: HostInfo[];
  current: HostInfo | undefined;
  choose: (id: string) => void;
  openAllHosts: () => void;
} {
  const me = useSession();
  const id = useHostId();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const all = me?.hosts ?? [];
  const current = me ? currentHost(me, id) : undefined;

  const choose = (next: string) => {
    const alreadyHostView = pathname === "/" && new URLSearchParams(search).get("view") === "host";
    const change = () => {
      if (next !== current?.id) switchHost(next);
    };
    setHomeView("host");
    // Keep section-level pages; bounce host-specific detail routes back to their parent section.
    const target = pathname === "/" ? undefined : hostSwitchTarget(pathname);
    if (target) {
      // Leave first, in one paint with the switch: the other host has no such guest, or another
      // one with the same number.
      void Promise.resolve(navigate(target, { flushSync: true })).then(change);
      return;
    }
    change();
    if (pathname === "/") {
      // Push from All hosts so Back returns there; replace when jumping between sibling hosts.
      void navigate("/?view=host", { replace: alreadyHostView, flushSync: true });
      window.scrollTo({ top: 0 });
    }
  };

  const openAllHosts = () => {
    setHomeView("all");
    void navigate("/");
    window.scrollTo({ top: 0 });
  };

  return { hosts: all.length > 1 ? all : [], all, current, choose, openAllHosts };
}

/** True while the "All hosts" Home is on screen (not the dashboard of one host). */
export function useAllHostsView(): boolean {
  const several = (useSession()?.hosts?.length ?? 0) > 1;
  const { pathname, search } = useLocation();
  return several && pathname === "/" && new URLSearchParams(search).get("view") !== "host";
}

/** Dot tone of a host: from the overview, else what the caller knows. */
export const hostTone = (summary: HostBrief | undefined, fallback: Tone = "off"): Tone => (summary ? (summary.ok ? "ok" : "err") : fallback);

/** Open alerts of a host as a small count; nothing at zero. */
export function HostAlertCount({ summary, onFill, expected }: {
  summary: HostBrief | undefined;
  /** On a filled (selected) pill. */
  onFill?: boolean;
  /** The count seen last time: its room is kept until `summary` is there. */
  expected?: number | undefined;
}) {
  const open = summary ? (summary.alerts?.open ?? 0) : (expected ?? 0);
  if (!open) return null;
  const critical = (summary?.alerts?.critical ?? 0) > 0;
  return (
    <span
      className={cx(
        "num inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-11 font-semibold leading-none",
        onFill ? "bg-bg/20 text-bg" : critical ? "bg-err-soft text-err" : "bg-warn-soft text-warn",
        !summary && "invisible",
      )}
    >
      {open}
      <span className="sr-only">{open === 1 ? " open alert" : " open alerts"}</span>
    </span>
  );
}

const hostDetail = (h: HostInfo) => {
  try {
    return [h.node, new URL(h.pve.url).host].filter(Boolean).join(" · ");
  } catch {
    return h.node || h.id;
  }
};

function hostOptionDescription(host: HostInfo, summary: HostBrief | undefined, wolOnline: boolean | undefined): ReactNode {
  if (summary) {
    if (!summary.ok || !summary.guests) return <Meta items={[hostDetail(host) || host.id, "unreachable"]} />;
    const parts = [
      `${summary.guests.running}/${summary.guests.total} guests`,
      summary.rebootRequired ? "reboot required" : undefined,
      hostDetail(host) || undefined,
    ];
    return <Meta items={parts} />;
  }
  if (wolOnline === false) return <Meta items={[hostDetail(host) || host.id, "not answering"]} />;
  return hostDetail(host);
}

/** While the sheet is closed. */
const unseen = () => undefined;

/** Reusable host picker BottomSheet enriched with live overview status, guest counts, and alerts. */
export function HostPickerSheet({
  open,
  onClose,
  all,
}: {
  open: boolean;
  onClose: () => void;
  all: boolean;
}) {
  const { hosts, current, choose, openAllHosts } = useHosts();
  const briefs = useOverview({ enabled: open && hosts.length > 1, interval: POLL_MS, select: open ? hostBriefs : unseen }).data;
  const byId = new Map((briefs ?? []).map((h) => [h.id, h]));
  if (!hosts.length || !current) return null;

  return (
    <BottomSheet pad="none" open={open} onClose={onClose} title="Switch host" subtitle={`${hosts.length} hosts`} desktopMode="menu">
      <SheetAction
        icon={<LayoutGrid size={18} aria-hidden />}
        label="All hosts"
        trailing={all ? <Check size={20} className="text-accent" aria-label="selected" /> : undefined}
        onClick={() => {
          onClose();
          openAllHosts();
        }}
      />
      <div className="mx-gutter my-1 border-t border-line desk:mx-3" />
      {hosts.map((h) => (
        <HostOption
          key={h.id}
          host={h}
          summary={byId.get(h.id)}
          selected={!all && h.id === current.id}
          open={open}
          onChoose={() => {
            onClose();
            choose(h.id);
          }}
        />
      ))}
    </BottomSheet>
  );
}

/** The host menu at the top of the desktop sidebar: the host's name with a chevron, or only
 *  `leading` when the sidebar is collapsed. Used where the sidebar does not list the hosts
 *  themselves. With a single host it is plain text. */
export function HostSwitcher({ leading, compact }: { leading?: ReactNode; compact?: boolean }) {
  const { hosts, current } = useHosts();
  const all = useAllHostsView();
  const [open, setOpen] = useState(false);
  const label = all ? "All hosts" : (current?.name ?? "PocketPVE");
  if (!hosts.length || !current) {
    if (compact) return <>{leading}</>;
    return (
      <span className="flex min-w-0 items-center gap-2">
        {leading}
        <span className="truncate">{label}</span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={compact ? `${label}. Switch host` : undefined}
        aria-label={`${label}. Switch host`}
        aria-haspopup="dialog"
        className={cx(
          "pressable relative flex items-center rounded-control",
          compact
            ? "size-10 justify-center"
            : "-my-1 min-w-0 max-w-full gap-2 py-1 text-left before:absolute before:-inset-x-1 before:-inset-y-2",
        )}
      >
        {leading}
        {!compact && (
          <>
            <span className="truncate">{label}</span>
            <ChevronDown size={18} strokeWidth={2.5} className="-ml-0.5 shrink-0 text-fg-2" aria-hidden />
          </>
        )}
      </button>
      <HostPickerSheet open={open} onClose={() => setOpen(false)} all={all} />
    </>
  );
}

const PILL =
  "tap-area inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-13 font-medium transition-colors";
const pillClass = (selected: boolean) =>
  cx(PILL, selected ? "border-transparent bg-fg text-bg" : "border-line bg-surface text-fg-2 hover:bg-surface-2 hover:text-fg");

/** The host strip under the Home header on phones and tablets: All, then every host with its
 *  state and open alerts, one tap each. Above MAX_INLINE_HOSTS the hosts move into a sheet. */
export function HostBar({ allHosts }: { allHosts?: boolean }) {
  const { hosts, current, choose, openAllHosts } = useHosts();
  const overview = useOverview({ enabled: hosts.length > 1, interval: allHosts ? POLL_MS : SLOW_POLL_MS, select: hostBriefs }).data;
  const [open, setOpen] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const currentId = allHosts ? undefined : current?.id;
  const [remembered] = useState(readAlertCounts);
  useEffect(() => {
    if (overview) writeAlertCounts(overview);
  }, [overview]);

  // Bring the selected host into view when the strip is wider than the screen.
  useLayoutEffect(() => {
    const el = selected.current;
    const strip = el?.parentElement;
    if (el && strip) strip.scrollLeft = el.offsetLeft - (strip.clientWidth - el.offsetWidth) / 2;
  }, [currentId]);

  if (hosts.length < 2 || !current) return null;
  const byId = new Map((overview ?? []).map((h) => [h.id, h]));
  const inline = hosts.length <= MAX_INLINE_HOSTS;

  return (
    <nav aria-label="Hosts" className="no-scrollbar relative -mt-1 flex items-center gap-1.5 overflow-x-auto px-gutter pb-2 pt-1.5 desk:hidden">
      <button type="button" aria-current={allHosts ? "page" : undefined} onClick={openAllHosts} className={pillClass(!!allHosts)}>
        <LayoutGrid size={14} aria-hidden />
        All
      </button>
      {inline ? (
        hosts.map((h) => {
          const active = h.id === currentId;
          const summary = byId.get(h.id);
          return (
            <button
              key={h.id}
              ref={active ? selected : undefined}
              type="button"
              aria-current={active ? "page" : undefined}
              onPointerDown={() => void warmHost(h.id)}
              onClick={() => choose(h.id)}
              className={pillClass(active)}
            >
              <span aria-hidden className="flex">
                <StatusDot tone={hostTone(summary)} size={9} />
              </span>
              <span className="max-w-[120px] truncate">{h.name}</span>
              {summary && !summary.ok && <span className="sr-only">, down</span>}
              <HostAlertCount summary={summary} onFill={active} expected={remembered[h.id]} />
            </button>
          );
        })
      ) : (
        <>
          <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className={cx(pillClass(!allHosts), "min-w-0 shrink")}>
            <span className="truncate">{current.name}</span>
            <ChevronDown size={14} className="shrink-0 opacity-75" aria-hidden />
          </button>
          <HostPickerSheet open={open} onClose={() => setOpen(false)} all={!!allHosts} />
        </>
      )}
    </nav>
  );
}

/** Which host a phone or tablet screen shows, in front of its subtitle. On a section page
 *  (Guests, Storage, ...) it is a menu that switches host in place; on the screen of one guest
 *  or storage it is only the name, since that item exists on this host alone. */
export function HostScope({ menu, more }: { menu: boolean; more: boolean }) {
  const { hosts, current } = useHosts();
  const [open, setOpen] = useState(false);
  const overview = useOverview({ enabled: hosts.length > 1, interval: false, select: hostBriefs }).data;
  if (hosts.length < 2 || !current) return null;
  if (!menu)
    return (
      <span className="flex max-w-[40%] shrink-0 items-center gap-1">
        <span className="truncate">{current.name}</span>
        {more && <span aria-hidden>·</span>}
      </span>
    );
  const summary = overview?.find((h) => h.id === current.id);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Host ${current.name}. Switch host`}
        aria-haspopup="dialog"
        className="pressable relative inline-flex h-5 max-w-[140px] shrink-0 items-center gap-1 rounded-full border border-line bg-surface px-2 text-11 font-medium text-fg before:absolute before:-inset-x-2 before:-bottom-1.5 before:-top-6 hover:border-line-strong"
      >
        <StatusDot tone={hostTone(summary, "ok")} size={7} />
        <span className="truncate">{current.name}</span>
        <ChevronDown size={12} className="-mr-0.5 shrink-0 text-fg-3" aria-hidden />
      </button>
      <HostPickerSheet open={open} onClose={() => setOpen(false)} all={false} />
    </>
  );
}

/** A host in the switcher sheet. Uses live overview data when available and probes Wake-on-LAN
 *  hosts while the sheet is open, offering "Wake host" when PVE does not answer. */
function HostOption({
  host,
  summary,
  selected,
  open,
  onChoose,
}: {
  host: HostInfo;
  summary: HostBrief | undefined;
  selected: boolean;
  open: boolean;
  onChoose: () => void;
}) {
  const wol = !!host.features.wol;
  const online = useHostOnline(host.id, open && wol).data;
  const wake = useWake(host.id);
  const down = wol && (online === false || summary?.ok === false || (wake !== undefined && wake.phase !== "online"));
  const tone = hostTone(summary, online === false ? "err" : online === true ? "ok" : "off");
  return (
    <div onPointerDown={() => void warmHost(host.id)}>
      <SheetAction
        icon={
          // The description says it in words; the button is named after the host.
          <span aria-hidden className="flex">
            <StatusDot tone={tone} size={11} />
          </span>
        }
        label={host.name}
        description={hostOptionDescription(host, summary, online)}
        trailing={
          <span className="flex shrink-0 items-center gap-2">
            {/* The desktop menu leaves the description out, which says this on a phone. */}
            {tone === "err" && <span className="hidden text-xs text-err desk:inline">down</span>}
            <HostAlertCount summary={summary} />
            {selected && <Check size={20} className="text-accent" aria-label="selected" />}
          </span>
        }
        onClick={onChoose}
      />
      {down && (
        <div className="pb-3 pl-[68px] pr-gutter desk:pb-1.5 desk:pl-[42px] desk:pr-3">
          <WakeHostButton hostId={host.id} size="sm" />
        </div>
      )}
    </div>
  );
}

function HostListRow({ host, selected, onChoose }: { host: HostInfo; selected: boolean; onChoose: (() => void) | undefined }) {
  const wol = !!host.features.wol;
  const online = useHostOnline(host.id, wol).data;
  return (
    <div>
      <ListRow
        leading={<Server size={18} className="text-fg-2" aria-hidden />}
        title={host.name}
        subtitle={online === false ? <Meta items={["not answering", hostDetail(host) || host.id]} /> : hostDetail(host)}
        trailing={selected ? <Check size={20} className="text-accent" aria-label="selected" /> : undefined}
        onClick={onChoose}
      />
      {wol && (
        <div className="-mt-1 pb-3 pl-[46px] pr-gutter">
          <WakeHostButton hostId={host.id} size="sm" label="Send wake packet" variant="secondary" />
        </div>
      )}
    </div>
  );
}

/** The host list for Settings: every host with several, or the only one when it can be woken. */
export function HostList() {
  const { hosts, all, current, choose } = useHosts();
  const list = hosts.length ? hosts : all.filter((h) => h.features.wol);
  if (!list.length) return null;
  return (
    <Card pad="none">
      {list.map((h) => (
        <HostListRow key={h.id} host={h} selected={hosts.length > 0 && h.id === current?.id} onChoose={hosts.length ? () => choose(h.id) : undefined} />
      ))}
    </Card>
  );
}
