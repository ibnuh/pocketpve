import { Archive, Bell, Boxes, Database, Gauge, Hand, History, ListChecks, Search, Server, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { usePendingApprovals } from "../lib/agents.ts";
import { useOpenAlertCount } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";
import { SidebarFrame, useRunningTaskCount } from "./BottomNav.tsx";
import { HostSwitcher } from "./HostSwitcher.tsx";

type Tone = "accent" | "warn" | "err";
const BADGE: Record<Tone, string> = { accent: "bg-accent text-accent-fg", warn: "bg-warn text-surface", err: "bg-err-solid text-white" };

function Item({ to, label, icon, end, count, tone = "accent", what }: { to: string; label: string; icon: ReactNode; end?: boolean; count?: number; tone?: Tone; what?: string }) {
  return (
    <li>
      <NavLink
        to={to}
        end={end ?? false}
        className={({ isActive }) =>
          cx(
            "flex h-9 items-center gap-3 rounded-control px-2.5 text-14 font-medium transition-colors",
            isActive ? "bg-accent-soft text-accent" : "text-fg-2 hover:bg-surface-2 hover:text-fg",
          )
        }
      >
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {!!count && (
          <span className={cx("num flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-11 font-bold", BADGE[tone])} aria-label={`${count} ${what}`}>
            {count}
          </span>
        )}
      </NavLink>
    </li>
  );
}

/** The labelled navigation at the `desk:` breakpoint, in place of the tab bar / icon rail
 *  (BottomNav). Loaded on demand, so a phone never downloads it. */
export default function Sidebar({ onSearch, searchKey }: { onSearch: () => void; searchKey: string }) {
  const running = useRunningTaskCount();
  const alerts = useOpenAlertCount();
  const approvals = usePendingApprovals();
  return (
    <SidebarFrame>
      <div className="flex h-header shrink-0 items-center gap-2.5 px-4 text-15 font-semibold">
        <img src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" width={28} height={28} className="shrink-0 rounded-[7px]" />
        <HostSwitcher sidebar />
      </div>
      <button
        type="button"
        onClick={onSearch}
        aria-label="Go to"
        aria-haspopup="dialog"
        className="pressable mx-2.5 mb-3 flex h-9 shrink-0 items-center gap-3 rounded-control border border-line bg-surface px-2.5 text-14 text-fg-2 hover:bg-surface-2 hover:text-fg"
      >
        <Search size={18} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">Go to…</span>
        <kbd className="hidden rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4 text-fg-3 pointer-fine:block" aria-hidden>
          {searchKey}
        </kbd>
      </button>
      <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pb-3">
        <ul className="space-y-0.5">
          <Item to="/" end label="Home" icon={<Gauge size={18} aria-hidden />} />
          <Item to="/guests" label="Guests" icon={<Boxes size={18} aria-hidden />} />
          <Item to="/storage" label="Storage" icon={<Database size={18} aria-hidden />} />
          <Item to="/backups" label="Backups" icon={<Archive size={18} aria-hidden />} />
          <Item to="/node" label="Node" icon={<Server size={18} aria-hidden />} />
        </ul>
        <ul className="mt-3 space-y-0.5 border-t border-line pt-3">
          <Item to="/tasks" label="Tasks" icon={<ListChecks size={18} aria-hidden />} count={running} what="running" />
          <Item to="/alerts" label="Alerts" icon={<Bell size={18} aria-hidden />} count={alerts.count} tone={alerts.critical ? "err" : "warn"} what="open" />
          {approvals > 0 && <Item to="/approvals" label="Approvals" icon={<Hand size={18} aria-hidden />} count={approvals} tone="warn" what="waiting" />}
          <Item to="/activity" label="Activity" icon={<History size={18} aria-hidden />} />
        </ul>
        <ul className="mt-auto pt-3">
          <Item to="/settings" label="Settings" icon={<Settings size={18} aria-hidden />} />
        </ul>
      </nav>
    </SidebarFrame>
  );
}
