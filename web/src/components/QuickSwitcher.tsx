import {
  Activity,
  Archive,
  ArrowRightLeft,
  Bell,
  Boxes,
  Database,
  Disc3,
  Gauge,
  Hand,
  HardDrive,
  History,
  Keyboard,
  ListChecks,
  Monitor,
  Moon,
  Network,
  Package,
  PackageOpen,
  Play,
  PlusCircle,
  Power,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Square,
  SquareTerminal,
  Sun,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useOpenAlertCount } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";
import { useFavourites } from "../lib/favourites.ts";
import { openOnHost, unsearchedNote, useGuestFind } from "../lib/guest-find.ts";
import type { FoundGuest } from "../lib/guest-find.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, guestPath, isRunning, runPowerAction } from "../lib/guests.ts";
import type { PowerAction, PowerActionDef } from "../lib/guests.ts";
import { useLast } from "../lib/hooks.ts";
import { useFinePointer } from "../lib/media.ts";
import { isGuest, isNode, isStorage } from "../lib/pve-types.ts";
import type { AuthedMe, ClusterResource, GuestResource, StorageResource } from "../lib/pve-types.ts";
import { mutationBlock, queryClient, useResources, useSession } from "../lib/queries.ts";
import { openShortcuts } from "../lib/quick-open.ts";
import { defaults, groupEntries, guestKey, search } from "../lib/quick-rank.ts";
import type { Command, Hit, QuickGroup, Searchable } from "../lib/quick-rank.ts";
import { matchingAddress } from "../lib/quick-search.ts";
import { setTheme, useAppearance } from "../lib/theme.ts";
import { toast } from "../lib/toast.ts";
import { useAllHostsView, useHosts } from "./HostSwitcher.tsx";
import { BottomSheet, ConfirmSheet, StatusDot } from "./ui/index.ts";

interface EntryBadge {
  count: number;
  tone: "warn" | "err";
  label: string;
}

/** A row on screen. */
interface Row {
  key: string;
  group: QuickGroup;
  label: string;
  detail?: string | undefined;
  badge?: EntryBadge;
  icon?: LucideIcon;
  /** A guest's, in place of an icon. */
  status?: string;
  /** Where it goes; rows without it run `run`. */
  to?: string;
  run?: () => void;
  /** Shift+Enter. */
  console?: string;
  /** The address the query found it by, under the name. */
  note?: string | undefined;
}

/** A row that is no guest and no command on one: it exists before it is searched. */
interface Entry extends Row, Searchable {}

function isCluster(data: readonly ClusterResource[]): boolean {
  let nodes = 0;
  return data.some((r) => isNode(r) && ++nodes > 1);
}

const POWER_ICON: Record<PowerAction, LucideIcon> = {
  start: Play,
  shutdown: Power,
  reboot: RotateCw,
  stop: Square,
};

const POWER_ALIASES: Record<PowerAction, string[]> = {
  start: ["start", "boot"],
  shutdown: ["shutdown", "power off"],
  reboot: ["reboot", "restart"],
  stop: ["stop", "kill"],
};

type GuestCommand = Command<GuestResource> & { icon: LucideIcon; power?: PowerActionDef };

/** What can be done to a guest from here, in the order it is offered. */
export const guestCommands = (me: AuthedMe): GuestCommand[] => [
  {
    action: "console",
    label: "Console",
    aliases: ["console", "terminal", "shell"],
    icon: SquareTerminal,
    when: (g) => isRunning(g) && !mutationBlock(me, g.vmid, "console"),
  },
  ...POWER_ACTIONS.map((power) => ({
    action: power.action,
    label: power.label,
    aliases: POWER_ALIASES[power.action],
    icon: POWER_ICON[power.action],
    power,
    when: (g: GuestResource) => power.when(g) && !mutationBlock(me, g.vmid),
  })),
];

const consolePath = (g: GuestResource) => (g.type === "qemu" ? `/console/qemu/${g.vmid}?mode=vnc` : `/console/lxc/${g.vmid}`);
const facts = (...list: (string | number | false | undefined)[]) => list.filter(Boolean).join(" · ");

export interface RowContext {
  me: AuthedMe;
  cluster: boolean;
  /** Named on every guest and command, on All hosts. */
  hostName: string | undefined;
  onConfirmPower: (guest: GuestResource, def: PowerActionDef, hostName?: string) => void;
}

export function guestRow(g: GuestResource, { me, cluster, hostName }: RowContext): Row {
  return {
    key: `guest:${guestKey(g)}`,
    group: "guest",
    label: guestName(g),
    detail: facts(hostName, `${GUEST_KIND[g.type].short} ${g.vmid}`, cluster && g.node, g.template && "template"),
    status: g.status ?? "unknown",
    to: guestPath(g),
    ...(isRunning(g) && !g.template && !mutationBlock(me, g.vmid, "console") ? { console: consolePath(g) } : {}),
  };
}

export function commandRow(g: GuestResource, { action, label, icon, power }: GuestCommand, { me, cluster, hostName, onConfirmPower }: RowContext): Row {
  return {
    key: `action:${action}:${guestKey(g)}`,
    group: "action",
    label: `${label}: ${guestName(g)}`,
    // On All hosts two hosts may have a guest of this name: a command says whose it acts on.
    detail: facts(hostName, `${GUEST_KIND[g.type].short} ${g.vmid}`, cluster && g.node),
    icon,
    ...(power
      ? {
          run: () => {
            if (mutationBlock(me, g.vmid)) return;
            if (power.confirm) onConfirmPower(g, power, hostName);
            else void runPowerAction(g, power.action);
          },
        }
      : { to: consolePath(g) }),
  };
}

/** One per storage name: a cluster lists it once per node. */
function storageEntries(data: readonly ClusterResource[], cluster: boolean): Entry[] {
  const byName = new Map<string, StorageResource[]>();
  for (const s of data) {
    if (!isStorage(s)) continue;
    const list = byName.get(s.storage);
    if (list) list.push(s);
    else byName.set(s.storage, [s]);
  }
  return [...byName].map(([name, list]) => ({
    key: `storage:${name}`,
    group: "storage",
    label: name,
    names: [name],
    detail: facts(list[0]?.plugintype, cluster && (list[0]?.shared ? "shared" : list.map((s) => s.node).join(", "))),
    icon: Database,
    to: `/storage/${encodeURIComponent(name)}`,
  }));
}

function pageEntries(me: AuthedMe, cluster: boolean, alerts: { count: number; critical: boolean }): Entry[] {
  const page = (
    to: string,
    label: string,
    I: LucideIcon,
    o: { also?: string[]; main?: boolean; detail?: string; badge?: EntryBadge } = {},
  ): Entry => ({
    key: to,
    group: "page",
    label,
    names: [label, ...(o.also ?? [])],
    icon: I,
    to,
    ...(o.main ? { main: true } : {}),
    ...(o.detail ? { detail: o.detail } : {}),
    ...(o.badge ? { badge: o.badge } : {}),
  });
  const tab = (value: string, label: string, I: LucideIcon, also: string[] = []) =>
    page(`/node?tab=${value}`, label, I, { also: [`Node ${label}`, ...also], detail: "Node" });

  const alertsEntry = page("/alerts", "Alerts", Bell, {
    also: alerts.count > 0 ? ["Open alerts", "Notifications"] : ["Notifications"],
    ...(alerts.count > 0
      ? {
          main: true,
          badge: {
            count: alerts.count,
            tone: alerts.critical ? "err" : "warn",
            label: `${alerts.count} open alert${alerts.count === 1 ? "" : "s"}`,
          },
        }
      : {}),
  });

  return [
    ...(alerts.count > 0 ? [alertsEntry] : []),
    page("/", "Home", Gauge, { main: true, also: ["Dashboard", "Overview"] }),
    page("/guests", "Guests", Boxes, { main: true, also: ["Virtual machines", "Containers"] }),
    page("/storage", "Storage", Database, { main: true }),
    page("/backups", "Backups", Archive, { main: true }),
    page("/node", "Node", Server, { main: true }),
    page("/tasks", "Tasks", ListChecks, { main: true }),
    ...(alerts.count === 0 ? [alertsEntry] : []),
    page("/activity", "Activity", History, { also: ["Activity log"] }),
    page("/settings", "Settings", Settings, { main: true }),
    page("/approvals", "Approvals", Hand),
    ...(mutationBlock(me)
      ? []
      : [
          page("/guests/new/ct", "New container", PlusCircle, { also: ["Create container", "New CT"] }),
          page("/guests/new/vm", "New VM", PlusCircle, { also: ["Create VM", "New virtual machine"] }),
        ]),
    ...(mutationBlock(me, undefined, "console") ? [] : [page("/console/node", "Node shell", SquareTerminal, { also: ["Terminal", "Console"] })]),
    tab("metrics", "Metrics", Activity, ["Graphs"]),
    tab("services", "Services", Wrench),
    tab("disks", "Disks", HardDrive, ["SMART"]),
    tab("network", "Network", Network),
    tab("firewall", "Firewall", ShieldCheck),
    tab("updates", "Updates", Package, ["Upgrade"]),
    tab("logs", "Logs", ScrollText, ["Syslog", "Journal"]),
    ...(cluster ? [tab("cluster", "Cluster", Server)] : []),
    page("/backups?tab=jobs", "Backup jobs", Archive),
    page("/backups?tab=runs", "Backup runs", Archive),
    page("/storage/library/iso", "ISO images", Disc3),
    page("/storage/library/templates", "Container templates", PackageOpen),
  ];
}

/** What the query finds, from the latest answer of the shared resources poll. */
function useRows(
  query: string,
  onConfirmPower: RowContext["onConfirmPower"],
): { rows: Row[]; start?: "favourites" | "running" | undefined; loading: boolean; finding: boolean; unsearched?: string | undefined } {
  const me = useSession();
  // No interval: the screens and the shell poll this query already.
  const resources = useResources<ClusterResource[]>(undefined, { interval: false });
  const favourites = useFavourites();
  const alerts = useOpenAlertCount();
  const appearance = useAppearance();
  const { hosts, current, choose } = useHosts();
  const allHosts = useAllHostsView();
  const navigate = useNavigate();
  const find = useGuestFind(query);
  if (!me) return { rows: [], loading: true, finding: false };

  const data = resources.data ?? [];
  const host = current?.id;
  // On All hosts no host is the one at hand, so every row names its own.
  const hostName = new Map(hosts.map((h) => [h.id, h.name]));
  const cluster = isCluster(data);
  const context: RowContext = { me, cluster, hostName: allHosts && host ? hostName.get(host) : undefined, onConfirmPower };

  // Global commands: theme, refresh, keyboard shortcuts.
  const themeEntry = (mode: Parameters<typeof setTheme>[0], label: string, names: string[], icon: LucideIcon, done: string): Entry => ({
    key: `action:theme-${mode}`,
    group: "action",
    label,
    names: [label, ...names],
    detail: appearance.mode === mode ? "Current" : "Theme",
    icon,
    run: () => {
      setTheme(mode);
      toast(done, { tone: "ok" });
    },
  });
  const globalActions: Entry[] = [
    themeEntry("dark", "Switch to dark mode", ["Dark mode", "Dark theme", "Theme dark"], Moon, "Switched to dark mode"),
    themeEntry("light", "Switch to light mode", ["Light mode", "Light theme", "Theme light"], Sun, "Switched to light mode"),
    themeEntry("system", "Use system theme", ["System theme", "Auto theme", "Theme system"], Monitor, "Using system theme"),
    {
      key: "action:refresh",
      group: "action",
      label: "Refresh data",
      names: ["Refresh data", "Reload data", "Refetch", "Sync"],
      detail: "Action",
      icon: RefreshCw,
      run: () => {
        toast("Refreshing data", { tone: "info" });
        void queryClient.refetchQueries({ type: "active" });
      },
    },
    {
      key: "action:shortcuts",
      group: "action",
      label: "Keyboard shortcuts",
      names: ["Keyboard shortcuts", "Shortcuts", "Hotkeys", "Help"],
      detail: "?",
      icon: Keyboard,
      run: openShortcuts,
    },
  ];

  const switches = hosts
    // On All hosts no host is open yet, so the last used one is a place to go as well.
    .filter((h) => allHosts || h.id !== current?.id)
    .map((h): Entry => ({
      key: `host:${h.id}`,
      group: "host",
      label: `${allHosts ? "Open" : "Switch to"} ${h.name}`,
      names: [`Switch to ${h.name}`, h.name],
      icon: ArrowRightLeft,
      run: () => choose(h.id),
    }));

  const foundRow = (g: FoundGuest): Row => ({
    key: `guest:${g.host}:${guestKey(g)}`,
    group: allHosts ? "guest" : "other",
    label: guestName(g),
    detail: facts(hostName.get(g.host), `${GUEST_KIND[g.type].short} ${g.vmid}`, g.template && "template"),
    status: g.status,
    run: () => openOnHost({ host: g.host, path: guestPath(g) }, host!, navigate),
  });
  const toRow = (hit: Hit<Entry, GuestResource, FoundGuest>): Row => {
    switch (hit.kind) {
      case "entry":
        return hit.entry;
      case "guest":
        return { ...guestRow(hit.guest, context), note: matchingAddress(hit.addresses, query) };
      case "command":
        return commandRow(hit.guest, hit.command as GuestCommand, context);
      case "found":
        return { ...foundRow(hit.guest), note: matchingAddress(hit.guest.addresses, query) };
    }
  };

  const guests = data.filter(isGuest);
  const entries = [...globalActions, ...storageEntries(data, cluster), ...pageEntries(me, cluster, alerts), ...switches];
  const state = { loading: resources.isPending, finding: find.pending, unsearched: unsearchedNote(find.unsearched) };
  if (!query.trim()) {
    const starred = new Set(favourites.filter((f) => f.host === host).map(guestKey));
    const start = defaults({ entries, guests }, (g) => starred.size > 0 && starred.has(guestKey(g)));
    return { rows: start.list.map(toRow), start: start.guests, ...state };
  }
  const hits = search(
    {
      entries,
      guests,
      cluster,
      commands: guestCommands(me),
      addresses: () => new Map(find.guests.filter((g) => g.host === host).map((g) => [guestKey(g), g.addresses])),
      found: find.guests.filter((g) => host !== undefined && g.host !== host && hostName.has(g.host)),
      // Other hosts' guests stand below what this host matches; on All hosts no host comes first.
      foundAs: allHosts ? "guest" : "other",
    },
    query,
  );
  return { rows: hits.map(toRow), ...state };
}

const GROUP_LABEL: Record<QuickGroup, string> = { guest: "Guests", action: "Actions", storage: "Storage", page: "Pages", host: "Hosts", other: "On other hosts" };
const KBD = "rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4";
const modified = (e: MouseEvent) => e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0;

/** What a row calls; the same object for as long as the dialog is open. */
interface RowEvents {
  hover: (key: string) => void;
  open: (key: string) => void;
  close: () => void;
  focus: () => void;
}

/** Drawn again only when what it shows changes: an arrow key redraws the row it leaves and the
 *  one it reaches. So `row` comes in pieces, as it is a new object after every key. */
const ResultRow = memo(function ResultRow({ id, rowKey, on, label, detail, note, badge, icon: Icon, status, to, events }: {
  id: string;
  rowKey: string;
  on: boolean;
  events: RowEvents;
} & Pick<Row, "label" | "detail" | "note" | "badge" | "icon" | "status" | "to">) {
  const props = {
    id,
    role: "option",
    "aria-selected": on,
    tabIndex: -1,
    className: cx("flex min-h-touch w-full items-center gap-3 rounded-control px-2.5 text-left desk:min-h-10", on && "bg-accent-soft"),
    // The text field keeps focus; onMouseMove, so that a still pointer does not take over the arrows.
    onMouseDown: (ev: MouseEvent) => ev.preventDefault(),
    onMouseMove: () => events.hover(rowKey),
    onFocus: events.focus,
  };
  const content = (
    <>
      <span className={cx("flex w-5 shrink-0 justify-center", on ? "text-accent" : "text-fg-2")}>
        {Icon ? <Icon size={18} aria-hidden /> : <StatusDot status={status ?? "unknown"} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-15 font-medium">{label}</span>
        {note && <span className="num block truncate text-13 text-fg-2">{note}</span>}
      </span>
      {badge && (
        <span
          className={cx(
            "num flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-11 font-bold",
            badge.tone === "err" ? "bg-err-solid text-white" : "bg-warn text-surface",
          )}
          aria-label={badge.label}
        >
          {badge.count}
        </span>
      )}
      {detail && <span className="num max-w-[45%] shrink-0 truncate text-13 text-fg-2">{detail}</span>}
    </>
  );
  return to ? (
    <Link
      to={to}
      {...props}
      onClick={(ev) => {
        // Modified clicks are the browser's: a new tab, with the switcher left open.
        if (!modified(ev)) events.close();
      }}
    >
      {content}
    </Link>
  ) : (
    <button type="button" {...props} onClick={() => events.open(rowKey)}>
      {content}
    </button>
  );
});

/** Searches, and so draws again for a key or an answer of the poll only. What moves the selection
 *  stays below it, in `Results`. */
function QuickSwitcherDialog({ onClose, onConfirmPower }: { onClose: () => void; onConfirmPower: RowContext["onConfirmPower"] }) {
  const [query, setQuery] = useState("");
  return <Results query={query} onQuery={setQuery} onClose={onClose} {...useRows(query, onConfirmPower)} />;
}

function Results({ query, onQuery, onClose, rows: found, start, loading, finding, unsearched }: {
  query: string;
  onQuery: (query: string) => void;
  onClose: () => void;
} & ReturnType<typeof useRows>) {
  // By key, not position: a poll that reorders the list must not move the selection.
  const [selected, setSelected] = useState<string>();
  const navigate = useNavigate();
  const { pathname, search: params } = useLocation();
  const fine = useFinePointer();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(false);

  const typed = query.trim() !== "";
  const groups = groupEntries(found);
  const rows = groups.flatMap(([, g]) => g);
  const active = rows.find((r) => r.key === selected) ?? rows[0];
  const index = active ? rows.indexOf(active) : -1;
  const optionId = (key: string) => `${id}-${key}`;

  useEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    const box = list.current;
    // At the first row, show its group label too.
    if (index === 0) box?.scrollTo({ top: 0 });
    else if (active) document.getElementById(optionId(active.key))?.scrollIntoView({ block: "nearest" });
  });

  const go = (to: string) => {
    onClose();
    void navigate(to, { replace: to === pathname + params });
  };
  const open = (e: Row) => {
    if (e.to) return go(e.to);
    onClose();
    e.run?.();
  };
  const latest = useRef({ rows, open, onClose });
  latest.current = { rows, open, onClose };
  const events = useMemo(
    (): RowEvents => ({
      hover: setSelected,
      open: (key) => {
        const row = latest.current.rows.find((r) => r.key === key);
        if (row) latest.current.open(row);
      },
      close: () => latest.current.onClose(),
      focus: () => input.current?.focus(),
    }),
    [],
  );

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const next = rows[(index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      follow.current = true;
      setSelected(next?.key);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!active || e.repeat) return;
      if (!e.shiftKey) open(active);
      else if (active.console) go(active.console);
    } else if (e.key === "Tab" && !e.shiftKey) {
      // The rows are not tab stops, so Tab from here would leave the dialog.
      e.preventDefault();
    }
  };

  const none = rows.length === 0;
  return (
    <BottomSheet
      open
      onClose={onClose}
      title="Go to or run..."
      pad="none"
      footer={
        fine ? (
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-3" aria-hidden>
            <span>
              <kbd className={KBD}>↑</kbd> <kbd className={KBD}>↓</kbd> move
            </span>
            <span>
              <kbd className={KBD}>Enter</kbd> open
            </span>
            {active?.console && (
              <span>
                <kbd className={KBD}>Shift Enter</kbd> console
              </span>
            )}
            <span className="ml-auto">
              <kbd className={KBD}>Esc</kbd> close
            </span>
          </p>
        ) : undefined
      }
    >
      <div className="relative mx-gutter mb-2 mt-1">
        <Search size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" aria-hidden />
        <input
          ref={input}
          data-autofocus
          type="text"
          role="combobox"
          aria-label="Go to a guest or page, or run a command"
          aria-expanded={!none}
          aria-controls={`${id}-list`}
          aria-activedescendant={active ? optionId(active.key) : undefined}
          aria-autocomplete="list"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder="Name, ID, tag, IP or page"
          value={query}
          onChange={(e) => {
            onQuery(e.target.value);
            setSelected(undefined);
            list.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={onKeyDown}
          className="h-touch w-full rounded-control border border-line bg-surface pl-10 pr-3 text-fg outline-none placeholder:text-fg-3 focus:border-accent focus:ring-2 focus:ring-accent/30"
        />
      </div>
      {/* A fixed height, so the dialog does not jump while typing. */}
      <div className="@container">
      <div ref={list} className="h-[min(480px,54dvh)] overflow-y-auto overscroll-contain pl-2.5 [scrollbar-gutter:stable]">
      <div className="pr-scroll-2.5">
        <div id={`${id}-list`} role="listbox" aria-label="Results">
          {groups.map(([group, members]) => (
            <div key={group} role="group" aria-labelledby={`${id}-group-${group}`}>
              <div id={`${id}-group-${group}`} role="presentation" className="px-2.5 pb-1 pt-2 text-xs font-medium text-fg-3">
                {group === "guest" && start ? (start === "favourites" ? "Favourites" : "Running") : GROUP_LABEL[group]}
              </div>
              {members.map((r) => (
                <ResultRow
                  key={r.key}
                  id={optionId(r.key)}
                  rowKey={r.key}
                  on={r === active}
                  label={r.label}
                  detail={r.detail}
                  note={r.note}
                  badge={r.badge}
                  icon={r.icon}
                  status={r.status}
                  to={r.to}
                  events={events}
                />
              ))}
            </div>
          ))}
        </div>
        {none && (
          <p className="px-2.5 py-6 text-center text-13 text-fg-2">
            {loading ? "Loading..." : finding ? "Searching..." : ["No match", unsearched].filter(Boolean).join(". ")}
          </p>
        )}
      </div>
      </div>
      </div>
      <p className="sr-only" role="status">
        {typed ? (none ? (loading || finding ? "Loading" : "No match") : `${rows.length} ${rows.length === 1 ? "result" : "results"}`) : ""}
      </p>
    </BottomSheet>
  );
}

/** The Ctrl+K command palette. AppShell loads it on first use; the outer shell stays mounted
 *  afterward so a ConfirmSheet triggered by a destructive command completes cleanly. */
export default function QuickSwitcher({ open = true, onClose }: { open?: boolean; onClose: () => void }) {
  const me = useSession();
  const [confirm, setConfirm] = useState<{ guest: GuestResource; def: PowerActionDef; hostName?: string | undefined } | undefined>();
  const c = useLast(confirm);

  return (
    <>
      {open && <QuickSwitcherDialog onClose={onClose} onConfirmPower={(guest, def, hostName) => setConfirm({ guest, def, hostName })} />}
      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => runPowerAction(c.guest, c.def.action)}
          title={`${c.def.label} this guest?`}
          subject={guestName(c.guest)}
          subjectDetail={[`${GUEST_KIND[c.guest.type].short} ${c.guest.vmid} on ${c.guest.node}`, c.hostName].filter(Boolean).join(" · ")}
          message={c.def.confirm}
          confirmLabel={`${c.def.label} ${GUEST_KIND[c.guest.type].short} ${c.guest.vmid}`}
          tone={c.def.destructive ? "danger" : "default"}
          blocked={mutationBlock(me, c.guest.vmid)}
        />
      )}
    </>
  );
}
