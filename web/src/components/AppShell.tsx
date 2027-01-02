import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComponentType } from "react";
import { Outlet, ScrollRestoration, useBlocker, useLocation, useNavigate, useNavigation, useNavigationType } from "react-router";
import { ApiError } from "../lib/api.ts";
import { cx } from "../lib/cx.ts";
import { GO_KEYS, GO_PREFIX, goStep } from "../lib/go-keys.ts";
import { followHost } from "../lib/guest-find.ts";
import { useHostId } from "../lib/host.ts";
import { takeOidcError } from "../lib/auth.ts";
import { useMe } from "../lib/queries.ts";
import { useAppLockWatcher } from "../lib/applock.ts";
import { closeTopSheet, sheetOpen } from "../lib/sheets.ts";
import { useDesk } from "../lib/media.ts";
import { setHomeView } from "../lib/overview.ts";
import { useStore } from "../lib/store.ts";
import { keepHostsWarm } from "../lib/warm-host.ts";
import {
  closeQuickSwitcher,
  closeShortcuts,
  openQuickSwitcher,
  quickSwitcherOpen,
  shortcutsOpen,
  toggleQuickSwitcher,
  toggleShortcuts,
} from "../lib/quick-open.ts";
import { toast } from "../lib/toast.ts";
import { BottomNav, SidebarFrame } from "./BottomNav.tsx";
import { HostScreen, StartOnAnsweringHost } from "./HostDown.tsx";
import { useAllHostsView } from "./HostSwitcher.tsx";
import { PullToRefresh } from "./PullToRefresh.tsx";
import { Dock } from "./TaskDock.tsx";
import { BottomSheet, ErrorState } from "./ui/index.ts";

/** When the shimmer of index.html's splash began, so that React's splash carries it on instead of
 *  starting over, which would show as a flash. Read before React replaces that markup. */
const shimmerStart = typeof document === "undefined" ? null : (document.querySelector("#root img")?.getAnimations?.()[0]?.startTime ?? null);

function carryOnShimmer(img: HTMLImageElement | null): void {
  const animation = img?.getAnimations?.()[0];
  if (animation && shimmerStart !== null) animation.startTime = shimmerStart;
}

export function Splash() {
  return (
    <div className="flex min-h-dvh items-center justify-center" role="status" aria-label="Loading">
      <img ref={carryOnShimmer} src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" width={56} height={56} className="animate-shimmer rounded-card" />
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

/** The strip's place, always at the top of the window. It counts as part of the top safe area, so
 *  headers, side navigation and whatever else sticks to the top start below it. Coloured before
 *  the strip has loaded, as one box without a border: on a phone the colour of a box inside it was
 *  seen to reach past the border, over the header. */
const DemoTop =
  DemoStrip &&
  function DemoTop() {
    useLayoutEffect(() => {
      const root = document.documentElement.style;
      root.setProperty("--demo-h", "calc(14px + 18px * var(--text-scale))");
      root.setProperty("--sat", "calc(env(safe-area-inset-top, 0px) + var(--demo-h))");
      return () => {
        root.removeProperty("--sat");
        root.removeProperty("--demo-h");
      };
    }, []);
    return (
      <div className="fixed inset-x-page top-0 z-[45] h-sat overflow-hidden bg-accent-soft">
        <Suspense>
          <DemoStrip />
        </Suspense>
      </div>
    );
  };

/** Thin bar at the very top while a lazy route chunk loads. */
function NavProgress() {
  const busy = useNavigation().state !== "idle";
  if (!busy) return null;
  return (
    <div className="fixed inset-x-page top-0 z-[60] h-0.5 overflow-hidden" aria-hidden>
      <div className="h-full w-2/5 animate-indeterminate bg-accent" />
    </div>
  );
}

/** Back with a sheet open closes the sheet. Links and buttons inside it still navigate. */
function SheetBack() {
  const blocker = useBlocker(useCallback(({ historyAction }: { historyAction: string }) => historyAction === "POP" && sheetOpen(), []));
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    closeTopSheet();
    blocker.reset();
  }, [blocker]);
  return null;
}

/** Says why a check with the identity provider failed: it comes back here, signed in as before. */
function ProviderCheck() {
  useEffect(() => {
    const text = takeOidcError();
    if (text) toast("Not verified", { tone: "error", detail: text });
  }, []);
  return null;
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

/** Loads the other hosts' Home in the background, so that switching to one shows it at once. */
function HostWarmer() {
  useEffect(() => keepHostsWarm(), []);
  return null;
}

/** Back across a jump to another host's guest (the search) returns to the host it came from. */
function HostHistory() {
  const { key } = useLocation();
  const type = useNavigationType();
  // Before the screen's own effects, so that nothing of it is read from the other host.
  useLayoutEffect(() => followHost(key, type), [key, type]);
  return null;
}

/** Screens about every host: the selected one changes nothing on them. */
const HOSTLESS = new Set(["/alerts", "/approvals", "/activity"]);

const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable=false])";
const KBD = "rounded-[4px] border border-line-strong bg-surface-2 px-1.5 py-0.5 font-mono text-12 leading-4 text-fg";

/** Ctrl+K (Cmd+K on Apple) and the command palette it opens. Mounted only where the shortcut may
 *  work: signed in, unlocked, and not on a console, where Ctrl+K belongs to the shell.
 *  The dialog's code loads on first use. */
function QuickSwitch() {
  const open = useStore(quickSwitcherOpen);
  const [Switcher, setSwitcher] = useState<ComponentType<{ open?: boolean; onClose: () => void }>>();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // By position too: a non-Latin layout types another letter on that key.
      const k = e.key.toLowerCase() === "k" || (e.code === "KeyK" && !/^[a-z]$/i.test(e.key));
      const mod = APPLE ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!k || !mod || e.shiftKey || e.altKey || e.defaultPrevented) return;
      const isOpen = quickSwitcherOpen.get();
      // Another dialog owns the keyboard.
      if (!isOpen && document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]')) return;
      e.preventDefault();
      if (!e.repeat) toggleQuickSwitcher();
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
        toast("Could not open the command palette", { tone: "error", detail: "Check the connection, then reload." });
      },
    );
  }, [open, Switcher]);
  // Keep mounted once loaded so a ConfirmSheet triggered by a destructive command stays open after the palette closes.
  return Switcher ? <Switcher open={open} onClose={closeQuickSwitcher} /> : null;
}

/** "g" then a letter. Outside fields and dialogs only, and not mounted on a console. */
function GoKeys({ several }: { several: boolean }) {
  const navigate = useNavigate();
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => {
    let armedAt: number | undefined;
    const onKey = (e: KeyboardEvent) => {
      // Shift on its own is on the way to "?" or a capital: it says nothing yet.
      if (e.key === "Shift") return;
      const busy =
        e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.defaultPrevented ||
        (e.target instanceof Element && e.target.closest(EDITABLE)) ||
        document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]');
      if (busy) {
        armedAt = undefined;
        return;
      }
      const step = goStep(armedAt, e.key, e.timeStamp);
      armedAt = step.armedAt;
      if (!step.to) return;
      e.preventDefault();
      // With several hosts "/" is all of them; "h" is the overview of the one in use.
      const home = step.to === "/" && several;
      if (home) setHomeView("host");
      void go.current(home ? "/?view=host" : step.to);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [several]);
  return null;
}

const SHORTCUTS: { keys: string[]; label: string; detail: string }[] = [
  { keys: APPLE ? ["⌘", "K"] : ["Ctrl", "K"], label: "Command palette", detail: "Jump to a guest, page, host, or run a command" },
  { keys: ["/"], label: "Focus search", detail: "Move focus to the search field on the current page" },
  { keys: ["J", "K"], label: "Next or previous row", detail: "Move through a table, then Enter to open the row" },
  { keys: ["Shift", "Enter"], label: "Open console", detail: "Launch the console for the selected guest in the command palette" },
  { keys: ["Shift", "F6"], label: "Leave or enter the console", detail: "In a console: move between it and the buttons above it" },
  { keys: ["?"], label: "Keyboard shortcuts", detail: "Show or hide this reference" },
  { keys: ["Esc"], label: "Close or clear", detail: "Close the active dialog or clear the current selection" },
];

function ShortcutKeys({ keys }: { keys: string[] }) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      {keys.map((k) => (
        <kbd key={k} className={KBD}>
          {k}
        </kbd>
      ))}
    </div>
  );
}

/** Global `?` shortcut and keyboard shortcuts reference dialog. */
function KeyboardShortcuts() {
  const open = useStore(shortcutsOpen);
  const desk = useDesk();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(EDITABLE)) return;
      const isOpen = shortcutsOpen.get();
      // Another dialog owns the keyboard.
      if (!isOpen && document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]')) return;
      e.preventDefault();
      if (!e.repeat) toggleShortcuts();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      closeShortcuts();
    };
  }, []);

  return (
    <BottomSheet open={open} onClose={closeShortcuts} title="Keyboard shortcuts" subtitle="Outside console screens, except where it says so">
      <div className="desk:grid desk:grid-cols-[3fr_2fr] desk:items-start desk:gap-x-6">
        <ul className="divide-y divide-line">
          {SHORTCUTS.map((item) => (
            <li key={item.label} className="flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-1 desk:py-2">
              <div className="min-w-0">
                <div className="text-15 font-medium text-fg">{item.label}</div>
                <div className="text-13 text-fg-2">{item.detail}</div>
              </div>
              <ShortcutKeys keys={item.keys} />
            </li>
          ))}
        </ul>
        {desk && (
          <section>
            <h3 className="pb-1 pt-1 text-13 font-semibold text-fg-2">Go to</h3>
            <ul className="divide-y divide-line">
              {GO_KEYS.map((x) => (
                <li key={x.key} className="flex items-center justify-between gap-3 py-1.5 last:pb-1">
                  <span className="min-w-0 truncate text-14 text-fg">{x.label}</span>
                  <ShortcutKeys keys={[GO_PREFIX, x.key]} />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </BottomSheet>
  );
}

const TRY_AGAIN_MS = 3000;

/** The screen for an app that could not start. While the server cannot be reached it tries
 *  again by itself, every few seconds in view and at once when the network is back. */
function CannotStart({ error, retry }: { error: unknown; retry: (opts: { cancelRefetch: boolean }) => Promise<unknown> }) {
  const [tapped, setTapped] = useState(false);
  // A refusal (wrong address, say) would only be refused again.
  const again = error instanceof ApiError && error.unreachable;
  useEffect(() => {
    if (!again) return;
    const tick = () => document.visibilityState === "visible" && void retry({ cancelRefetch: false });
    // What is in flight was sent before the network came back: start over.
    const online = () => void retry({ cancelRefetch: true });
    const timer = setInterval(tick, TRY_AGAIN_MS);
    window.addEventListener("online", online);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [again, retry]);
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center">
      <ErrorState
        error={error}
        onRetry={() => {
          setTapped(true);
          void retry({ cancelRefetch: true }).finally(() => setTapped(false));
        }}
        retrying={tapped}
      />
      {again && <p className="-mt-6 text-xs text-fg-3">Trying again…</p>}
    </div>
  );
}

/** Root layout: auth gate, app lock, page outlet, bottom nav, floating dock. */
export function AppShell() {
  const me = useMe();
  const hostId = useHostId();
  const { pathname } = useLocation();
  const fullscreen = pathname.startsWith("/console");
  const desk = useDesk();
  const allHosts = useAllHostsView();

  // A query without data forgets its error each time it asks again; the screen must not.
  const lastError = useRef<unknown>(null);
  if (me.error) lastError.current = me.error;
  if (!me.data) return lastError.current ? <CannotStart error={lastError.current} retry={me.refetch} /> : <Splash />;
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
  // observer keeps showing the previous host's data. A screen about every host is not: opening
  // a host from it would first draw that same screen anew.
  const hostKey = hostId ?? "";
  return (
    <>
      <NavProgress />
      <SheetBack />
      <ProviderCheck />
      {(me.data.hosts?.length ?? 0) > 1 && <HostHistory />}
      <AppLockWatcher minutes={me.data.lock?.minutes ?? null} />
      {(me.data.hosts?.length ?? 0) > 1 && !fullscreen && <HostWarmer />}
      {(me.data.hosts?.length ?? 0) > 1 && !fullscreen && <StartOnAnsweringHost />}
      {DemoTop && !fullscreen && <DemoTop />}
      <div
        className={cx(
          // Beside the rail the shell already clears the left safe area, so pages skip it (--page-sal).
          !fullscreen && "pb-[calc(var(--spacing-nav)+var(--sab)+16px)] wide:pb-4 wide:pl-[calc(var(--rail)+var(--sal))] wide:[--page-sal:0px]",
        )}
      >
        <Fragment key={allHosts || HOSTLESS.has(pathname) ? "all" : `host:${hostKey}`}>
          <HostScreen>
            <Outlet />
          </HostScreen>
        </Fragment>
      </div>
      {!fullscreen && !desk && <BottomNav />}
      <Fragment key={hostKey}>
        {!fullscreen && <PullToRefresh />}
        {!fullscreen && desk && (
          <Suspense fallback={<SidebarFrame />}>
            <Sidebar onSearch={openQuickSwitcher} searchKey={APPLE ? "⌘K" : "Ctrl K"} />
          </Suspense>
        )}
        <Dock nav={!fullscreen} />
        {!fullscreen && <QuickSwitch />}
        {!fullscreen && <KeyboardShortcuts />}
        {!fullscreen && desk && <GoKeys several={(me.data.hosts?.length ?? 0) > 1} />}
      </Fragment>
      <ScrollRestoration />
    </>
  );
}
