import { Fragment, Suspense, lazy, useEffect } from "react";
import { Outlet, ScrollRestoration, useLocation, useNavigation } from "react-router";
import { cx } from "../lib/cx.ts";
import { useHostId } from "../lib/host.ts";
import { useMe } from "../lib/queries.ts";
import { useAppLockWatcher } from "../lib/applock.ts";
import { useDesk } from "../lib/media.ts";
import { BottomNav, SidebarFrame } from "./BottomNav.tsx";
import { PullToRefresh } from "./PullToRefresh.tsx";
import { Dock } from "./TaskDock.tsx";
import { ErrorState } from "./ui/index.ts";

export function Splash() {
  return (
    <div className="flex min-h-dvh items-center justify-center" role="status" aria-label="Loading">
      <img src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" width={56} height={56} className="animate-shimmer rounded-card" />
    </div>
  );
}

// Signed out and locked are rare screens: keep them out of the startup bundle.
const Login = lazy(() => import("../pages/Login.tsx"));
const loadLockScreen = () => import("./LockScreen.tsx");
// Desktop only: phones and tablets keep the tab bar / rail and never load it.
const Sidebar = lazy(() => import("./Sidebar.tsx"));
const LockScreen = lazy(() => loadLockScreen().then((m) => ({ default: m.LockScreen })));
// The demo build's "Demo" strip; null (and gone) in the normal build.
const DemoStrip = import.meta.env.VITE_DEMO ? lazy(() => import("../demo/ui.tsx").then((m) => ({ default: m.DemoStrip }))) : null;

/** Thin bar at the very top while a lazy route chunk loads. */
function NavProgress() {
  const busy = useNavigation().state !== "idle";
  if (!busy) return null;
  return (
    <div className="fixed inset-x-0 top-0 z-[60] h-0.5 overflow-hidden" aria-hidden>
      <div className="h-full w-2/5 animate-indeterminate bg-accent" />
    </div>
  );
}

/** The app lock's idle and background watch, while the app is unlocked. */
function AppLockWatcher({ minutes }: { minutes: number | null }) {
  useAppLockWatcher(minutes);
  // With the lock on, have the lock screen ready (also offline) before it is needed.
  useEffect(() => {
    if (minutes) void loadLockScreen().catch(() => {});
  }, [minutes]);
  return null;
}

/** Root layout: auth gate, app lock, page outlet, bottom nav, floating dock. */
export function AppShell() {
  const me = useMe();
  const hostId = useHostId();
  const { pathname } = useLocation();
  const fullscreen = pathname.startsWith("/console");
  const desk = useDesk();

  if (me.isPending) return <Splash />;
  if (!me.data) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <ErrorState error={me.error} onRetry={() => void me.refetch()} retrying={me.isFetching} />
      </div>
    );
  }
  if (!me.data.authenticated)
    return (
      <Suspense fallback={<Splash />}>
        <Login />
      </Suspense>
    );
  if (me.data.locked)
    return (
      <Suspense fallback={<Splash />}>
        <LockScreen me={me.data} />
      </Suspense>
    );

  // Keyed by host: a switch remounts the screen, the nav badge and the dock, so no
  // observer keeps showing the previous host's data.
  return (
    <Fragment key={hostId ?? ""}>
      <NavProgress />
      <AppLockWatcher minutes={me.data.lock?.minutes ?? null} />
      {DemoStrip && !fullscreen && (
        <Suspense fallback={null}>
          <DemoStrip />
        </Suspense>
      )}
      <div
        className={cx(
          // Beside the rail the shell already clears the left safe area, so pages skip it (--page-sal).
          !fullscreen && "pb-[calc(var(--spacing-nav)+var(--sab)+16px)] wide:pb-4 wide:pl-[calc(var(--rail)+var(--sal))] wide:[--page-sal:0px]",
        )}
      >
        <Outlet />
      </div>
      {!fullscreen && <PullToRefresh />}
      {!fullscreen &&
        (desk ? (
          <Suspense fallback={<SidebarFrame />}>
            <Sidebar />
          </Suspense>
        ) : (
          <BottomNav />
        ))}
      <Dock nav={!fullscreen} />
      <ScrollRestoration />
    </Fragment>
  );
}
