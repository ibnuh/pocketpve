import { Fragment, Suspense, lazy, useEffect, useState } from "react";
import type { ComponentType } from "react";
import { Outlet, ScrollRestoration, useLocation, useNavigation } from "react-router";
import { cx } from "../lib/cx.ts";
import { useHostId } from "../lib/host.ts";
import { useMe } from "../lib/queries.ts";
import { useAppLockWatcher } from "../lib/applock.ts";
import { useDesk } from "../lib/media.ts";
import { createStore, useStore } from "../lib/store.ts";
import { toast } from "../lib/toast.ts";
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

const quickSwitcher = createStore(false);
const openQuickSwitcher = () => quickSwitcher.set(true);
const closeQuickSwitcher = () => quickSwitcher.set(false);
const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Ctrl+K (Cmd+K on Apple) and the dialog it opens. Mounted only where the shortcut may
 *  work: signed in, unlocked, and not on a console, where Ctrl+K belongs to the shell.
 *  The dialog's code loads on first use. */
function QuickSwitch() {
  const open = useStore(quickSwitcher);
  const [Switcher, setSwitcher] = useState<ComponentType<{ onClose: () => void }>>();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // By position too: a non-Latin layout types another letter on that key.
      const k = e.key.toLowerCase() === "k" || (e.code === "KeyK" && !/^[a-z]$/i.test(e.key));
      const mod = APPLE ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!k || !mod || e.shiftKey || e.altKey || e.defaultPrevented) return;
      const isOpen = quickSwitcher.get();
      // Another dialog owns the keyboard.
      if (!isOpen && document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]')) return;
      e.preventDefault();
      if (!e.repeat) quickSwitcher.set(!isOpen);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      closeQuickSwitcher();
    };
  }, []);
  useEffect(() => {
    if (!open || Switcher) return;
    // Not lazy(): a chunk that fails to load must not take the whole screen down.
    import("./QuickSwitcher.tsx").then(
      (m) => setSwitcher(() => m.default),
      () => {
        closeQuickSwitcher();
        toast("Could not open the quick switcher", { tone: "error", detail: "Check the connection, then reload." });
      },
    );
  }, [open, Switcher]);
  return open && Switcher ? <Switcher onClose={closeQuickSwitcher} /> : null;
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
            <Sidebar onSearch={openQuickSwitcher} searchKey={APPLE ? "⌘K" : "Ctrl K"} />
          </Suspense>
        ) : (
          <BottomNav />
        ))}
      <Dock nav={!fullscreen} />
      {!fullscreen && <QuickSwitch />}
      <ScrollRestoration />
    </Fragment>
  );
}
