import { Activity, Archive, ArrowRightLeft, Bell, Boxes, Database, Disc3, Gauge, Hand, HardDrive, History, ListChecks, Network, Package, PackageOpen, PlusCircle, ScrollText, Search, Server, Settings, ShieldCheck, SquareTerminal, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useFavourites } from "../lib/favourites.ts";
import { GUEST_KIND, guestName, guestPath, isRunning, parseTags } from "../lib/guests.ts";
import { currentHost, useHostId } from "../lib/host.ts";
import { useFinePointer } from "../lib/media.ts";
import { isGuest, isNode, isStorage } from "../lib/pve-types.ts";
import type { AuthedMe, ClusterResource, StorageResource } from "../lib/pve-types.ts";
import { mutationBlock, useResources, useSession } from "../lib/queries.ts";
import { defaultEntries, groupEntries, searchEntries } from "../lib/quick-search.ts";
import type { QuickGroup, Searchable } from "../lib/quick-search.ts";
import { cx } from "../lib/cx.ts";
import { useHosts } from "./HostSwitcher.tsx";
import { BottomSheet, StatusDot } from "./ui/index.ts";

interface Entry extends Searchable {
  key: string;
  label: string;
  detail?: string;
  icon: ReactNode;
  /** Where it goes; entries without it run `run`. */
  to?: string;
  run?: () => void;
  /** Shift+Enter. */
  console?: string;
  favourite?: boolean;
  main?: boolean;
}

const icon = (I: LucideIcon) => <I size={18} aria-hidden />;

function pageEntries(me: AuthedMe, cluster: boolean): Entry[] {
  const page = (to: string, label: string, I: LucideIcon, o: { also?: string[]; main?: boolean; detail?: string } = {}): Entry => ({
    key: to,
    group: "page",
    label,
    names: [label, ...(o.also ?? [])],
    icon: icon(I),
    to,
    ...(o.main ? { main: true } : {}),
    ...(o.detail ? { detail: o.detail } : {}),
  });
  const tab = (value: string, label: string, I: LucideIcon, also: string[] = []) =>
    page(`/node?tab=${value}`, label, I, { also: [`Node ${label}`, ...also], detail: "Node" });
  return [
    page("/", "Home", Gauge, { main: true, also: ["Dashboard", "Overview"] }),
    page("/guests", "Guests", Boxes, { main: true, also: ["Virtual machines", "Containers"] }),
    page("/storage", "Storage", Database, { main: true }),
    page("/backups", "Backups", Archive, { main: true }),
    page("/node", "Node", Server, { main: true }),
    page("/tasks", "Tasks", ListChecks, { main: true }),
    page("/alerts", "Alerts", Bell),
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

/** Everything that can be jumped to, from the latest answer of the shared resources poll. */
function useEntries(): { entries: Entry[]; loading: boolean } {
  const me = useSession();
  // No interval: the screens and the shell poll this query already.
  const resources = useResources<ClusterResource[]>(undefined, { interval: false });
  const favourites = useFavourites();
  const hostId = useHostId();
  const { hosts, current, choose } = useHosts();
  if (!me) return { entries: [], loading: true };
  const data = resources.data ?? [];
  const cluster = data.filter(isNode).length > 1;
  const host = currentHost(me, hostId)?.id;

  const guests = data.filter(isGuest).map((g): Entry => {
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
      running,
      favourite: favourites.some((f) => f.host === host && f.type === g.type && f.vmid === g.vmid),
      detail: [`${kind} ${g.vmid}`, cluster && g.node, g.template && "template"].filter(Boolean).join(" · "),
      icon: <StatusDot status={g.status ?? "unknown"} />,
      to: guestPath(g),
      ...(running && !mutationBlock(me, g.vmid, "console") ? { console: console_ } : {}),
    };
  });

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

  const others = hosts
    .filter((h) => h.id !== current?.id)
    .map((h): Entry => ({
      key: `host:${h.id}`,
      group: "host",
      label: `Switch to ${h.name}`,
      names: [`Switch to ${h.name}`, h.name],
      icon: icon(ArrowRightLeft),
      run: () => choose(h.id),
    }));

  return { entries: [...guests, ...storages, ...pageEntries(me, cluster), ...others], loading: resources.isPending };
}

const GROUP_LABEL: Record<QuickGroup, string> = { guest: "Guests", storage: "Storage", page: "Pages", host: "Hosts" };
const KBD = "rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4";
const modified = (e: MouseEvent) => e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0;

/** The Ctrl+K dialog. AppShell loads it on first use and mounts it only while it is open. */
export default function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const { entries, loading } = useEntries();
  const [query, setQuery] = useState("");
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
  const groups = groupEntries(start ? start.list : searchEntries(entries, query));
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
        <span className="min-w-0 flex-1 truncate text-15 font-medium">{e.label}</span>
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
      title="Go to"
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
          aria-label="Go to a guest or page"
          aria-expanded={!none}
          aria-controls={`${id}-list`}
          aria-activedescendant={active ? optionId(active.key) : undefined}
          aria-autocomplete="list"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder="Name, ID, tag or page"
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
              <div id={`${id}-group-${group}`} role="presentation" className="px-2.5 pb-1 pt-2 text-2xs font-semibold uppercase tracking-wide text-fg-3">
                {group === "guest" && start ? (start.guests === "favourites" ? "Favourites" : "Running") : GROUP_LABEL[group]}
              </div>
              {members.map(row)}
            </div>
          ))}
        </div>
        {none && <p className="px-2.5 py-6 text-center text-13 text-fg-2">{loading ? "Loading…" : "No match"}</p>}
      </div>
      <p className="sr-only" role="status">
        {typed ? (none ? (loading ? "Loading" : "No match") : `${rows.length} ${rows.length === 1 ? "result" : "results"}`) : ""}
      </p>
    </BottomSheet>
  );
}
