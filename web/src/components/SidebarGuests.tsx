import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { useIsCluster } from "../lib/cluster-queries.ts";
import { cx } from "../lib/cx.ts";
import { guestPath } from "../lib/guests.ts";
import { isGuest } from "../lib/pve-types.ts";
import type { ClusterResource, GuestResource } from "../lib/pve-types.ts";
import { useResources } from "../lib/queries.ts";
import { openRowMenu } from "../lib/row-keys.ts";
import { drawnLines, lineTops, sidebarGuests, sidebarLines, sidebarRows, type SidebarGuest } from "../lib/sidebar-guests.ts";
import { GuestActionSheet } from "./GuestActionSheet.tsx";
import { FastLink } from "./ui/FastLink.tsx";
import { StatusDot } from "./ui/index.ts";

const CLOSED_KEY = "pp-sidebar-guests-closed";

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(CLOSED_KEY) !== "1";
  } catch {
    return true;
  }
}

function writeOpen(open: boolean): void {
  try {
    if (open) window.localStorage.removeItem(CLOSED_KEY);
    else window.localStorage.setItem(CLOSED_KEY, "1");
  } catch {
    /* private mode or storage disabled */
  }
}

/** 33px with its gap (GUEST_LINE). */
const Row = memo(function Row({ g, active, onMenu }: { g: SidebarGuest; active: boolean; onMenu: (id: string) => void }) {
  return (
    <li className="mb-px h-8">
      <FastLink
        to={guestPath(g)}
        aria-current={active ? "page" : undefined}
        onContextMenu={(e) => openRowMenu(e, () => onMenu(g.id))}
        className={cx(
          "flex h-8 items-center gap-2.5 rounded-control px-2.5 text-13 transition-colors",
          active ? "bg-accent-soft font-medium text-accent" : "text-fg-2 hover:bg-surface-2 hover:text-fg",
        )}
      >
        <StatusDot status={g.status} size={9} />
        <span className="min-w-0 flex-1 truncate">{g.name}</span>
        {g.template && <span className="sr-only">template</span>}
        <span className="num shrink-0 font-mono text-11 text-fg-3">{g.vmid}</span>
      </FastLink>
    </li>
  );
});

/** The action menu of one guest, with its live data. Mounted once a menu was asked for, so
 *  the list itself does not follow every poll. */
export function RowMenu({ id, onClose }: { id: string | undefined; onClose: () => void }) {
  const guest = useResources(useCallback((d: ClusterResource[]) => (id ? d.find((g): g is GuestResource => isGuest(g) && g.id === id) : undefined), [id])).data;
  return <GuestActionSheet guest={guest} onClose={onClose} />;
}

/** The guests, by node in a cluster. Of a long list only the lines near the visible part are
 *  drawn: 1000 guests would add 6000 elements to every screen. */
function List({ guests, byNode, onMenu }: { guests: readonly SidebarGuest[]; byNode: boolean; onMenu: (id: string) => void }) {
  const { pathname } = useLocation();
  const ref = useRef<HTMLUListElement>(null);
  const lines = useMemo(() => sidebarLines(guests, byNode), [guests, byNode]);
  const tops = useMemo(() => lineTops(lines), [lines]);
  const [[from, to], setDrawn] = useState(() => drawnLines(tops, 0, 0));
  useLayoutEffect(() => {
    const list = ref.current;
    const box = list?.closest<HTMLElement>("[data-sidebar-scroll]");
    if (!list || !box) return;
    const look = () => {
      const top = box.getBoundingClientRect().top - list.getBoundingClientRect().top;
      const next = drawnLines(tops, top, top + box.clientHeight);
      setDrawn((old) => (old[0] === next[0] && old[1] === next[1] ? old : next));
    };
    look();
    box.addEventListener("scroll", look, { passive: true });
    // The window's height, and the links above the list that push it down.
    const ro = new ResizeObserver(look);
    for (const el of [box, ...box.children]) ro.observe(el);
    return () => {
      box.removeEventListener("scroll", look);
      ro.disconnect();
    };
  }, [tops]);
  const end = Math.min(to, lines.length);
  return (
    <ul ref={ref} style={{ paddingTop: tops[Math.min(from, end)], paddingBottom: tops[lines.length]! - tops[end]! }}>
      {lines.slice(from, end).map((l) =>
        "node" in l ? (
          // 26px (NODE_LINE).
          <li key={`node/${l.node}`} className="h-6.5 truncate px-2.5 pt-2 font-mono text-11 font-medium text-fg-3">
            {l.node}
          </li>
        ) : (
          <Row key={l.guest.id} g={l.guest} active={pathname === guestPath(l.guest)} onMenu={onMenu} />
        ),
      )}
    </ul>
  );
}

/** Every guest of the selected host, as the Proxmox web UI has them in its tree. It scrolls
 *  with the links above it. */
export function SidebarGuests() {
  const rows = useResources(sidebarRows, { interval: false }).data;
  const guests = useMemo(() => rows && sidebarGuests(rows), [rows]);
  const cluster = useIsCluster();
  const [open, setOpen] = useState(readOpen);
  const [menu, setMenu] = useState<string>();
  const [asked, setAsked] = useState(false);
  const onMenu = useCallback((id: string) => {
    setAsked(true);
    setMenu(id);
  }, []);
  const toggle = () => {
    writeOpen(!open);
    setOpen(!open);
  };
  if (!guests?.length) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="mt-3 border-t border-line">
      {/* Stays at the top while the guests under it scroll by. */}
      <h2 className="sticky top-0 z-10 bg-surface pb-0.5 pt-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex h-7 w-full items-center gap-1.5 rounded-control px-2.5 text-xs font-medium text-fg-3 hover:bg-surface-2 hover:text-fg"
        >
          <Chevron size={13} aria-hidden />
          <span className="min-w-0 flex-1 text-left">All guests</span>
          <span className="num">{guests.length}</span>
        </button>
      </h2>
      {open && (
        <nav aria-label="Guest list">
          <List guests={guests} byNode={cluster} onMenu={onMenu} />
        </nav>
      )}
      {asked && <RowMenu id={menu} onClose={() => setMenu(undefined)} />}
    </section>
  );
}
