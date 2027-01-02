import { Boxes, Database, Gauge, ListChecks, Server } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink, useLocation } from "react-router";
import { cx } from "../lib/cx.ts";
import { useHostId } from "../lib/host.ts";
import { setHomeView, useHomeView } from "../lib/overview.ts";
import { POLL_MS, SLOW_POLL_MS, isConsoleTask, isRunningTask, qk, useClusterTasks, useSession, useShellPoll } from "../lib/queries.ts";
import type { PveTask } from "../lib/pve-types.ts";
import { useOpenAlertCount } from "../lib/alerts.ts";

interface Dest {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
}

const DESTS: Dest[] = [
  { to: "/", label: "Home", icon: <Gauge size={22} aria-hidden />, end: true },
  { to: "/guests", label: "Guests", icon: <Boxes size={22} aria-hidden /> },
  { to: "/storage", label: "Storage", icon: <Database size={22} aria-hidden /> },
  { to: "/tasks", label: "Tasks", icon: <ListChecks size={22} aria-hidden /> },
  { to: "/node", label: "Node", icon: <Server size={22} aria-hidden /> },
];

const runningCount = (tasks: PveTask[]): number => tasks.filter((t) => isRunningTask(t) && !isConsoleTask(t)).length;

/** Running tasks for the nav badge, and the shared poll for `cluster/tasks` (used by Home
 *  too): every POLL_MS while a non-console task runs, every SLOW_POLL_MS otherwise. */
export function useRunningTaskCount(): number {
  const running = useClusterTasks({ interval: false, select: runningCount }).data ?? 0;
  useShellPoll(qk.clusterTasks, running > 0 ? POLL_MS : SLOW_POLL_MS);
  return running;
}

/** The empty side panel of Sidebar.tsx, also shown while that chunk loads. */
export function SidebarFrame({ children }: { children?: ReactNode }) {
  return (
    <aside aria-label="Sidebar" className="fixed inset-y-0 left-0 z-40 flex w-[calc(var(--rail)+var(--sal))] flex-col border-r border-line bg-surface pb-sab pl-[var(--sal)] pt-sat">
      {children}
    </aside>
  );
}

function RunningBadge() {
  const running = useRunningTaskCount();
  if (!running) return null;
  return (
    <span
      className="num absolute -top-1 right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-10 font-bold text-accent-fg"
      aria-label={`${running} running`}
    >
      {running}
    </span>
  );
}

/** Bottom tab bar on phones, left rail at >= 900 px. At >= 1200 px the shell shows Sidebar instead.
 *  It stays mounted through a host switch, so only the badge, which reads the selected host,
 *  is keyed by it. */
export function BottomNav() {
  const hostId = useHostId();
  const alerts = useOpenAlertCount();
  const me = useSession();
  const view = useHomeView();
  const { pathname, search } = useLocation();
  const several = (me?.hosts?.length ?? 0) > 1;
  const onHostHome = several && pathname === "/" && new URLSearchParams(search).get("view") === "host";
  // Returning to Home from another tab restores the host dashboard if one was open;
  // tapping Home while already on a host dashboard pops back to All hosts (/).
  const homeTo = several && view === "host" && pathname !== "/" ? "/?view=host" : "/";
  return (
    <nav
      aria-label="Main"
      className={cx(
        "fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/90 pb-sab backdrop-blur-md",
        // Landscape phones: the rail grows by the left safe area (notch) and keeps its icons clear of it.
        "wide:inset-y-0 wide:right-auto wide:w-[calc(var(--rail)+var(--sal))] wide:border-t-0 wide:border-r wide:pb-0 wide:pl-[var(--sal)] wide:pt-[max(12px,var(--sat))]",
      )}
    >
      <ul className="mx-auto flex h-nav max-w-page items-stretch wide:h-auto wide:flex-col wide:gap-1">
        {DESTS.map((d) => {
          const isHome = d.to === "/";
          const target = isHome ? homeTo : d.to;
          return (
          <li key={d.to} className="flex-1 wide:flex-none">
            <NavLink
              to={target}
              end={d.end ?? false}
              onClick={
                isHome && onHostHome
                  ? () => {
                      setHomeView("all");
                    }
                  : undefined
              }
              className={({ isActive }) =>
                cx(
                  "group relative flex h-full flex-col items-center justify-center gap-0.5 text-2xs font-medium transition-colors wide:h-16",
                  isActive ? "text-accent" : "text-fg-2",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span
                    className={cx(
                      "relative flex h-7 w-14 items-center justify-center rounded-full transition-colors",
                      isActive && "bg-accent-soft",
                    )}
                  >
                    {d.icon}
                    {d.to === "/" && alerts.count > 0 && (
                      <span
                        className={cx(
                          "num absolute -top-1 right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-10 font-bold",
                          alerts.critical ? "bg-err-solid text-white" : "bg-warn text-surface",
                        )}
                        aria-label={`${alerts.count} open alert${alerts.count === 1 ? "" : "s"}`}
                      >
                        {alerts.count}
                      </span>
                    )}
                    {d.to === "/tasks" && <RunningBadge key={hostId ?? ""} />}
                  </span>
                  <span>{d.label}</span>
                </>
              )}
            </NavLink>
          </li>
          );
        })}
      </ul>
    </nav>
  );
}
