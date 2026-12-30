import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, memo, useCallback, useState } from "react";
import { useLocation } from "react-router";
import { useIsCluster } from "../lib/cluster-queries.ts";
import { cx } from "../lib/cx.ts";
import { guestPath } from "../lib/guests.ts";
import { useGuests, useResources } from "../lib/queries.ts";
import { openRowMenu } from "../lib/row-keys.ts";
import { sidebarGuests, type SidebarGuest } from "../lib/sidebar-guests.ts";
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

const Row = memo(function Row({ g, active, onMenu }: { g: SidebarGuest; active: boolean; onMenu: (id: string) => void }) {
  return (
    <li className="row-cv [--row-h:32px]">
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
function RowMenu({ id, onClose }: { id: string | undefined; onClose: () => void }) {
  const guests = useGuests();
  return <GuestActionSheet guest={id ? guests.data?.find((g) => g.id === id) : undefined} onClose={onClose} />;
}

/** Every guest of the selected host, as the Proxmox web UI has them in its tree. It scrolls
 *  with the links above it. */
export function SidebarGuests() {
  const guests = useResources(sidebarGuests, { interval: false }).data;
  const cluster = useIsCluster();
  const { pathname } = useLocation();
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
          <ul className="space-y-px">
            {guests.map((g, i) => (
              <Fragment key={g.id}>
                {cluster && g.node !== guests[i - 1]?.node && <li className="truncate px-2.5 pb-0.5 pt-2 font-mono text-11 font-medium text-fg-3 first:pt-0.5">{g.node}</li>}
                <Row g={g} active={pathname === guestPath(g)} onMenu={onMenu} />
              </Fragment>
            ))}
          </ul>
        </nav>
      )}
      {asked && <RowMenu id={menu} onClose={() => setMenu(undefined)} />}
    </section>
  );
}
