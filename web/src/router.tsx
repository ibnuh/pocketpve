import type { ComponentType } from "react";
import { createBrowserRouter, createHashRouter } from "react-router";
import type { RouteObject } from "react-router";
import { AppShell, Splash } from "./components/AppShell.tsx";
import { RouteError } from "./components/RouteError.tsx";
import type { LoadPage } from "./lib/ahead.ts";
import { pageAt } from "./lib/early.ts";
import type { PageLoader, PageModule } from "./lib/early.ts";
import * as home from "./pages/Home.tsx";

/** One lazily loaded page with its own error boundary.
 *  To add a screen: create web/src/pages/MyPage.tsx with a default export that renders
 *  <Page ...>, then add `page("my/path/:id", () => import("./pages/MyPage.tsx"))` below. Export
 *  `reads` from it too (lib/ahead.ts) so that it opens filled in. */
function page(path: string, load: PageLoader): RouteObject {
  const common = {
    handle: load, // for pageAt
    lazy: async (): Promise<{ Component: ComponentType }> => {
      try {
        return { Component: (await load()).default };
      } catch (error) {
        // A chunk that fails to load (offline, or a stale tab after a deploy) must end up
        // in the route's ErrorBoundary. The router does not reliably surface a rejected
        // lazy() for routes without a loader (it rendered an empty outlet in testing), so
        // resolve with a component that rethrows during render instead.
        return {
          Component: () => {
            throw error;
          },
        };
      }
    },
    ErrorBoundary: RouteError,
  };
  return { path, ...common };
}

// The demo (a static site under any sub-path, no fallback route) keeps the route in the hash.
const createRouter = import.meta.env.VITE_DEMO ? createHashRouter : createBrowserRouter;

/** Home is where the app (and the installed PWA) opens: part of the startup bundle. */
const homeRoute: RouteObject = {
  index: true,
  handle: (async (): Promise<PageModule> => home) satisfies PageLoader,
  Component: home.default,
  ErrorBoundary: RouteError,
};

const routes: RouteObject[] = [
  {
    // Auth gate + chrome (bottom nav, task pills, toasts). Hides the nav on /console.
    Component: AppShell,
    ErrorBoundary: RouteError,
    HydrateFallback: Splash,
    children: [
      homeRoute,
      page("guests", () => import("./pages/GuestList.tsx")),
      page("guests/new/ct", () => import("./pages/NewContainer.tsx")),
      page("guests/new/vm", () => import("./pages/NewVm.tsx")),
      page("guests/:type/:vmid", () => import("./pages/GuestDetail.tsx")),
      page("storage", () => import("./pages/StorageList.tsx")),
      page("storage/:storage", () => import("./pages/StorageDetail.tsx")),
      // Two segments deep, so that no storage name is shadowed by them.
      page("storage/library/iso", () => import("./pages/IsoImages.tsx")),
      page("storage/library/templates", () => import("./pages/Templates.tsx")),
      page("backups", () => import("./pages/Backups.tsx")),
      page("tasks", () => import("./pages/TaskList.tsx")),
      page("tasks/:upid", () => import("./pages/TaskDetail.tsx")),
      page("node", () => import("./pages/NodePage.tsx")),
      page("console/:kind/:vmid?", () => import("./pages/ConsolePage.tsx")),
      page("settings", () => import("./pages/Settings.tsx")),
      page("alerts", () => import("./pages/Alerts.tsx")),
      page("activity", () => import("./pages/Activity.tsx")),
      page("approvals", () => import("./pages/Approvals.tsx")),
      page("*", () => import("./pages/NotFound.tsx")),
    ],
  },
];

export const router = createRouter(routes);

/** Fetches a screen's code ahead of the navigation, and hands what the screen reads first to
 *  `read`. A failure is ignored: the navigation itself loads again and handles it. */
export const preloadPage: LoadPage = async (href, read) => {
  const page = pageAt(routes, href);
  try {
    const { reads } = (await page?.load()) ?? {};
    if (page && reads) await read(reads(page));
  } catch {
    /* see above */
  }
};
