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
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useOpenAlertCount } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";
import { useFavourites } from "../lib/favourites.ts";
import type { Favourite } from "../lib/favourites.ts";
import { openOnHost, unsearchedNote, useGuestFind } from "../lib/guest-find.ts";
import type { FoundGuest } from "../lib/guest-find.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, guestPath, isRunning, parseTags, runPowerAction } from "../lib/guests.ts";
import type { PowerAction, PowerActionDef } from "../lib/guests.ts";
import { useFinePointer } from "../lib/media.ts";
import { isGuest, isNode, isStorage } from "../lib/pve-types.ts";
import type { AuthedMe, ClusterResource, GuestResource, StorageResource } from "../lib/pve-types.ts";
import { mutationBlock, queryClient, useResources, useSession } from "../lib/queries.ts";
import { openShortcuts } from "../lib/quick-open.ts";
import { defaultEntries, groupEntries, matchingAddress, nameOrder, searchEntries } from "../lib/quick-search.ts";
import type { QuickGroup, Searchable } from "../lib/quick-search.ts";
import { setTheme, useAppearance } from "../lib/theme.ts";
import { toast } from "../lib/toast.ts";
import { useAllHostsView, useHosts } from "./HostSwitcher.tsx";
import { BottomSheet, ConfirmSheet, StatusDot } from "./ui/index.ts";

interface EntryBadge {
  count: number;
  tone: "warn" | "err";
  label: string;
}

interface Entry extends Searchable {
  key: string;
  label: string;
  detail?: string;
  badge?: EntryBadge;
  icon: ReactNode;
  /** Where it goes; entries without it run `run`. */
  to?: string;
  run?: () => void;
  /** Shift+Enter. */
  console?: string;
  /** The address the query found it by, under the name. */
  note?: string;
  favourite?: boolean;
  main?: boolean;
}

const isCluster = (data: readonly ClusterResource[]): boolean => data.filter(isNode).length > 1;
const icon = (I: LucideIcon) => <I size={18} aria-hidden />;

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
    icon: icon(I),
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

/** What comes from the resources poll: guests, the commands on them, and storages. On a big host
 *  this is most of the work, so `useEntries` keeps it: a new input must become a parameter. */
function resourceEntries(
  me: AuthedMe,
  data: readonly ClusterResource[],
  favourites: readonly Favourite[],
  found: readonly FoundGuest[],
  host: string | undefined,
  /** Named on every guest, on All hosts. */
  hostName: string | undefined,
  onConfirmPower: (guest: GuestResource, def: PowerActionDef) => void,
): { guests: Entry[]; guestActions: Entry[]; storages: Entry[] } {
  const cluster = isCluster(data);
  const addresses = new Map(found.filter((g) => g.host === host).map((g) => [`${g.type}/${g.vmid}`, g.addresses]));

  const guestList = data.filter(isGuest);
  const guests = guestList.map((g): Entry => {
    const kind = GUEST_KIND[g.type].short;
    const name = guestName(g);
    const running = isRunning(g);
    const console_ = g.type === "qemu" ? `/console/qemu/${g.vmid}?mode=vnc` : `/console/lxc/${g.vmid}`;
    return {
      key: `guest:${g.type}/${g.vmid}`,
      group: "guest",
      label: name,
      names: [name],
      ids: [String(g.vmid), `${kind} ${g.vmid}`, `${kind}${g.vmid}`],
      tags: parseTags(g.tags),
      ...(cluster ? { node: g.node } : {}),
      addresses: addresses.get(`${g.type}/${g.vmid}`) ?? [],
      running,
      favourite: favourites.some((f) => f.host === host && f.type === g.type && f.vmid === g.vmid),
      detail: [hostName, `${kind} ${g.vmid}`, cluster && g.node, g.template && "template"].filter(Boolean).join(" · "),
      icon: <StatusDot status={g.status ?? "unknown"} />,
      to: guestPath(g),
      ...(running && !g.template && !mutationBlock(me, g.vmid, "console") ? { console: console_ } : {}),
    };
  });

  // Guest quick commands: console and applicable power actions (respecting mutationBlock).
  const orderedGuests = [...guestList]
    .filter((g) => !g.template)
    .sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || nameOrder.compare(guestName(a), guestName(b)));

  const guestActions: Entry[] = [];
  for (const g of orderedGuests) {
    const kind = GUEST_KIND[g.type].short;
    const name = guestName(g);
    const running = isRunning(g);
    const detail = [`${kind} ${g.vmid}`, cluster && g.node].filter(Boolean).join(" · ");
    const consolePath = g.type === "qemu" ? `/console/qemu/${g.vmid}?mode=vnc` : `/console/lxc/${g.vmid}`;

    if (running && !mutationBlock(me, g.vmid, "console")) {
      guestActions.push({
        key: `action:console:${g.type}/${g.vmid}`,
        group: "action",
        label: `Console: ${name}`,
        names: [`Console: ${name}`, `console ${name}`, `terminal ${name}`, `shell ${name}`],
        ids: [`console ${g.vmid}`, `console ${kind} ${g.vmid}`, `console ${kind}${g.vmid}`],
        ...(cluster ? { node: g.node } : {}),
        running: true,
        detail,
        icon: icon(SquareTerminal),
        to: consolePath,
      });
    }

    if (!mutationBlock(me, g.vmid)) {
      for (const def of POWER_ACTIONS) {
        if (!def.when(g)) continue;
        const aliases = POWER_ALIASES[def.action];
        guestActions.push({
          key: `action:${def.action}:${g.type}/${g.vmid}`,
          group: "action",
          label: `${def.label}: ${name}`,
          names: [`${def.label}: ${name}`, ...aliases.map((a) => `${a} ${name}`)],
          ids: [`${def.action} ${g.vmid}`, `${def.action} ${kind} ${g.vmid}`, `${def.action} ${kind}${g.vmid}`],
          ...(cluster ? { node: g.node } : {}),
          running,
          detail,
          icon: icon(POWER_ICON[def.action]),
          run: () => {
            if (mutationBlock(me, g.vmid)) return;
            if (def.confirm) onConfirmPower(g, def);
            else void runPowerAction(g, def.action);
          },
        });
      }
    }
  }

  // One row per storage name: a cluster lists it once per node.
  const byName = new Map<string, StorageResource[]>();
  for (const s of data.filter(isStorage)) byName.set(s.storage, [...(byName.get(s.storage) ?? []), s]);
  const storages = [...byName].map(([name, list]): Entry => {
    const where = list[0]?.shared ? "shared" : list.map((s) => s.node).join(", ");
    return {
      key: `storage:${name}`,
      group: "storage",
      label: name,
      names: [name],
      detail: [list[0]?.plugintype, cluster && where].filter(Boolean).join(" · "),
      icon: icon(Database),
      to: `/storage/${encodeURIComponent(name)}`,
    };
  });

  return { guests, guestActions, storages };
}

/** Everything that can be jumped to or run, from the latest answer of the shared resources poll. */
function useEntries(
  query: string,
  onConfirmPower: (guest: GuestResource, def: PowerActionDef) => void,
): { entries: Entry[]; others: Entry[]; loading: boolean; finding: boolean; unsearched?: string } {
  const me = useSession();
  // No interval: the screens and the shell poll this query already.
  const resources = useResources<ClusterResource[]>(undefined, { interval: false });
  const favourites = useFavourites();
  const alerts = useOpenAlertCount();
  const appearance = useAppearance();
  const { hosts, current, choose } = useHosts();
  const allHosts = useAllHostsView();
  const navigate = useNavigate();
  const found = useGuestFind(query);
  const host = current?.id;
  // On All hosts no host is the one at hand, so every row names its own.
  const hostName = new Map(hosts.map((h) => [h.id, h.name]));
  const ownName = allHosts && host ? hostName.get(host) : undefined;
  // Once per answer of the poll, not on every key, arrow and hover.
  const built = useMemo(
    () => me && resourceEntries(me, resources.data ?? [], favourites, found.guests, host, ownName, onConfirmPower),
    [me, resources.data, favourites, found.guests, host, ownName, onConfirmPower],
  );
  if (!me || !built) return { entries: [], others: [], loading: true, finding: false };

  const others = found.guests
    .filter((g) => host !== undefined && g.host !== host && hostName.has(g.host))
    .map((g): Entry => {
      const kind = GUEST_KIND[g.type].short;
      const name = guestName(g);
      return {
        key: `guest:${g.host}:${g.type}/${g.vmid}`,
        group: allHosts ? "guest" : "other",
        label: name,
        names: [name],
        ids: [String(g.vmid), `${kind} ${g.vmid}`, `${kind}${g.vmid}`],
        tags: parseTags(g.tags),
        addresses: g.addresses ?? [],
        running: g.status === "running",
        detail: [hostName.get(g.host), `${kind} ${g.vmid}`, g.template && "template"].filter(Boolean).join(" · "),
        icon: <StatusDot status={g.status} />,
        run: () => openOnHost({ host: g.host, path: guestPath(g) }, host!, navigate),
      };
    });

  // Global commands: theme, refresh, keyboard shortcuts.
  const globalActions: Entry[] = [
    {
      key: "action:theme-dark",
      group: "action",
      label: "Switch to dark mode",
      names: ["Switch to dark mode", "Dark mode", "Dark theme", "Theme dark"],
      detail: appearance.mode === "dark" ? "Current" : "Theme",
      icon: icon(Moon),
      run: () => {
        setTheme("dark");
        toast("Switched to dark mode", { tone: "ok" });
      },
    },
    {
      key: "action:theme-light",
      group: "action",
      label: "Switch to light mode",
      names: ["Switch to light mode", "Light mode", "Light theme", "Theme light"],
      detail: appearance.mode === "light" ? "Current" : "Theme",
      icon: icon(Sun),
      run: () => {
        setTheme("light");
        toast("Switched to light mode", { tone: "ok" });
      },
    },
    {
      key: "action:theme-system",
      group: "action",
      label: "Use system theme",
      names: ["Use system theme", "System theme", "Auto theme", "Theme system"],
      detail: appearance.mode === "system" ? "Current" : "Theme",
      icon: icon(Monitor),
      run: () => {
        setTheme("system");
        toast("Using system theme", { tone: "ok" });
      },
    },
    {
      key: "action:refresh",
      group: "action",
      label: "Refresh data",
      names: ["Refresh data", "Reload data", "Refetch", "Sync"],
      detail: "Action",
      icon: icon(RefreshCw),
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
      icon: icon(Keyboard),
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
      icon: icon(ArrowRightLeft),
      run: () => choose(h.id),
    }));

  return {
    entries: [...built.guests, ...globalActions, ...built.guestActions, ...built.storages, ...pageEntries(me, isCluster(resources.data ?? []), alerts), ...switches],
    others,
    loading: resources.isPending,
    finding: found.pending,
    unsearched: unsearchedNote(found.unsearched),
  };
}

const GROUP_LABEL: Record<QuickGroup, string> = { guest: "Guests", action: "Actions", storage: "Storage", page: "Pages", host: "Hosts", other: "On other hosts" };
const KBD = "rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4";
const modified = (e: MouseEvent) => e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0;

function QuickSwitcherDialog({
  onClose,
  onConfirmPower,
}: {
  onClose: () => void;
  onConfirmPower: (guest: GuestResource, def: PowerActionDef) => void;
}) {
  const [query, setQuery] = useState("");
  const { entries, others, loading, finding, unsearched } = useEntries(query, onConfirmPower);
  // By key, not position: a poll that reorders the list must not move the selection.
  const [selected, setSelected] = useState<string>();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const fine = useFinePointer();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(false);

  const typed = query.trim() !== "";
  const start = typed ? undefined : defaultEntries(entries);
  // Other hosts' guests stand below what this host matches; on All hosts no host comes first.
  const all = others[0]?.group === "guest";
  const matches = start ? start.list : [...searchEntries(all ? [...entries, ...others] : entries, query), ...(all ? [] : searchEntries(others, query))];
  const groups = groupEntries(matches.map((e) => (start || !e.addresses ? e : { ...e, note: matchingAddress(e.addresses, query) })));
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
    void navigate(to, { replace: to === pathname + search });
  };
  const open = (e: Entry) => {
    if (e.to) return go(e.to);
    onClose();
    e.run?.();
  };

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

  const row = (e: Entry) => {
    const on = e === active;
    const props = {
      id: optionId(e.key),
      role: "option",
      "aria-selected": on,
      tabIndex: -1,
      className: cx("flex min-h-touch w-full items-center gap-3 rounded-control px-2.5 text-left desk:min-h-10", on && "bg-accent-soft"),
      // The text field keeps focus; onMouseMove, so that a still pointer does not take over the arrows.
      onMouseDown: (ev: MouseEvent) => ev.preventDefault(),
      onMouseMove: () => setSelected(e.key),
      onFocus: () => input.current?.focus(),
    };
    const content = (
      <>
        <span className={cx("flex w-5 shrink-0 justify-center", on ? "text-accent" : "text-fg-2")}>{e.icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-15 font-medium">{e.label}</span>
          {e.note && <span className="num block truncate text-13 text-fg-2">{e.note}</span>}
        </span>
        {e.badge && (
          <span
            className={cx(
              "num flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-11 font-bold",
              e.badge.tone === "err" ? "bg-err-solid text-white" : "bg-warn text-surface",
            )}
            aria-label={e.badge.label}
          >
            {e.badge.count}
          </span>
        )}
        {e.detail && <span className="num max-w-[45%] shrink-0 truncate text-13 text-fg-2">{e.detail}</span>}
      </>
    );
    return e.to ? (
      <Link
        key={e.key}
        to={e.to}
        {...props}
        onClick={(ev) => {
          // Modified clicks are the browser's: a new tab, with the switcher left open.
          if (!modified(ev)) onClose();
        }}
      >
        {content}
      </Link>
    ) : (
      <button key={e.key} type="button" {...props} onClick={() => open(e)}>
        {content}
      </button>
    );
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
            setQuery(e.target.value);
            setSelected(undefined);
            list.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={onKeyDown}
          className="h-touch w-full rounded-control border border-line bg-surface pl-10 pr-3 text-fg outline-none placeholder:text-fg-3 focus:border-accent focus:ring-2 focus:ring-accent/30"
        />
      </div>
      {/* A fixed height, so the dialog does not jump while typing. */}
      <div ref={list} className="h-[min(480px,54dvh)] overflow-y-auto overscroll-contain px-2.5">
        <div id={`${id}-list`} role="listbox" aria-label="Results">
          {groups.map(([group, members]) => (
            <div key={group} role="group" aria-labelledby={`${id}-group-${group}`}>
              <div id={`${id}-group-${group}`} role="presentation" className="px-2.5 pb-1 pt-2 text-xs font-medium text-fg-3">
                {group === "guest" && start ? (start.guests === "favourites" ? "Favourites" : "Running") : GROUP_LABEL[group]}
              </div>
              {members.map(row)}
            </div>
          ))}
        </div>
        {none && (
          <p className="px-2.5 py-6 text-center text-13 text-fg-2">
            {loading ? "Loading..." : finding ? "Searching..." : ["No match", unsearched].filter(Boolean).join(". ")}
          </p>
        )}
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
  const [confirm, setConfirm] = useState<{ guest: GuestResource; def: PowerActionDef } | undefined>();
  const lastConfirm = useRef(confirm);
  if (confirm) lastConfirm.current = confirm;
  const c = confirm ?? lastConfirm.current;

  return (
    <>
      {open && <QuickSwitcherDialog onClose={onClose} onConfirmPower={(guest, def) => setConfirm({ guest, def })} />}
      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => runPowerAction(c.guest, c.def.action)}
          title={`${c.def.label} this guest?`}
          subject={guestName(c.guest)}
          subjectDetail={`${GUEST_KIND[c.guest.type].short} ${c.guest.vmid} on ${c.guest.node}`}
          message={c.def.confirm}
          confirmLabel={`${c.def.label} ${GUEST_KIND[c.guest.type].short} ${c.guest.vmid}`}
          tone={c.def.destructive ? "danger" : "default"}
          blocked={mutationBlock(me, c.guest.vmid)}
        />
      )}
    </>
  );
}
