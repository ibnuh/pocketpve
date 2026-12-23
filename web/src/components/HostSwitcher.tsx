import { Check, ChevronDown, LayoutGrid, Server } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { currentHost, useHostId } from "../lib/host.ts";
import type { HostInfo } from "../lib/pve-types.ts";
import { useSession } from "../lib/queries.ts";
import { setHomeView, useHomeView } from "../lib/overview.ts";
import { switchHost } from "../lib/switch-host.ts";
import { useDesk } from "../lib/media.ts";
import { useHostOnline, useWake } from "../lib/wake.ts";
import { BottomSheet, Card, ListRow, SheetAction } from "./ui/index.ts";
import { WakeHostButton } from "./WakeHostButton.tsx";

/** Top-level sections that exist on every host: switching hosts stays right here. */
const SECTION_ROUTES = new Set(["/", "/guests", "/storage", "/backups", "/tasks", "/node", "/alerts", "/activity", "/settings", "/approvals"]);

/** Where to land after switching hosts from `pathname`, or undefined to stay put. */
function hostSwitchTarget(pathname: string): string | undefined {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (SECTION_ROUTES.has(path)) return undefined;
  if (path.startsWith("/guests/")) return "/guests";
  if (path.startsWith("/storage/")) return "/storage";
  if (path.startsWith("/tasks/")) return "/tasks";
  if (path.startsWith("/console/")) return "/";
  return "/";
}

/** The server's hosts and the selected one; `hosts` is empty when there is only one. */
export function useHosts(): { hosts: HostInfo[]; all: HostInfo[]; current: HostInfo | undefined; choose: (id: string) => void } {
  const me = useSession();
  const id = useHostId();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const all = me?.hosts ?? [];
  const current = me ? currentHost(me, id) : undefined;
  const choose = (next: string) => {
    // Picking a host means looking at that host, also from the "All hosts" Home.
    setHomeView("host");
    if (next === current?.id) return;
    switchHost(next);
    // Keep section-level pages; bounce host-specific detail routes back to their parent section.
    const target = hostSwitchTarget(pathname);
    if (target) void navigate(target);
  };
  return { hosts: all.length > 1 ? all : [], all, current, choose };
}

const hostDetail = (h: HostInfo) => [h.node, new URL(h.pve.url).host].filter(Boolean).join(" · ");

/** The page title as a host menu: the selected host (or "All hosts") with a chevron; tapping
 *  it opens a sheet with "All hosts" and every host. With a single host it is plain text, and
 *  at `desk:` too: there the `sidebar` one is the menu. */
export function HostSwitcher({ leading, allHosts, sidebar }: { leading?: ReactNode; allHosts?: boolean; sidebar?: boolean }) {
  const { hosts, current, choose } = useHosts();
  const view = useHomeView();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const desk = useDesk();
  // The sidebar is on every page: it says "All hosts" only while that is what is on screen.
  const all = allHosts ?? (sidebar && hosts.length > 0 && view === "all" && pathname === "/");
  const label = all ? "All hosts" : (current?.name ?? "PocketPVE");
  if (!hosts.length || !current || (desk && !sidebar)) {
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
        aria-label={`${label}. Switch host`}
        aria-haspopup="dialog"
        className="pressable relative -my-1 flex max-w-full min-w-0 items-center gap-2 rounded-control py-1 text-left before:absolute before:-inset-x-1 before:-inset-y-2"
      >
        {leading}
        <span className="truncate">{label}</span>
        <ChevronDown size={18} strokeWidth={2.5} className="-ml-0.5 shrink-0 text-fg-2" aria-hidden />
      </button>
      <BottomSheet pad="none" open={open} onClose={() => setOpen(false)} title="Show" subtitle={`${hosts.length} hosts`}>
        <SheetAction
          icon={<LayoutGrid size={18} aria-hidden />}
          label="All hosts"
          description="Every host at a glance"
          trailing={all ? <Check size={20} className="text-accent" aria-label="selected" /> : undefined}
          onClick={() => {
            setOpen(false);
            setHomeView("all");
            // From the desktop sidebar this is reachable on every page.
            if (pathname !== "/") void navigate("/");
          }}
        />
        {hosts.map((h) => (
          <HostOption
            key={h.id}
            host={h}
            selected={!all && h.id === current.id}
            open={open}
            onChoose={() => {
              setOpen(false);
              choose(h.id);
            }}
          />
        ))}
      </BottomSheet>
    </>
  );
}

/** A host in the switcher sheet. A host with Wake-on-LAN is probed while the sheet is open,
 *  and offers "Wake host" when PVE does not answer. */
function HostOption({ host, selected, open, onChoose }: { host: HostInfo; selected: boolean; open: boolean; onChoose: () => void }) {
  const wol = !!host.features.wol;
  const online = useHostOnline(host.id, open && wol).data;
  const wake = useWake(host.id);
  const down = wol && (online === false || (wake !== undefined && wake.phase !== "online"));
  return (
    <div>
      <SheetAction
        icon={<Server size={18} aria-hidden />}
        label={host.name}
        description={online === false ? `${hostDetail(host) || host.id} · not answering` : hostDetail(host)}
        trailing={selected ? <Check size={20} className="text-accent" aria-label="selected" /> : undefined}
        onClick={onChoose}
      />
      {down && (
        <div className="pb-3 pl-[68px] pr-gutter">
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
        subtitle={online === false ? `not answering · ${hostDetail(host) || host.id}` : hostDetail(host)}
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
