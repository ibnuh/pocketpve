/**
 * The engine behind React Router's `<RouterProvider>`: which page is open, and the way there.
 *
 * It stands in for the library's `createBrowserRouter`, which also holds loaders, actions,
 * fetchers, redirects and hydration in one function that no bundler can take apart. This app reads
 * its data with React Query and uses none of them, yet every start fetched and parsed them. What the
 * library's components and hooks ask of a router (links, `useNavigate`, `useBlocker`,
 * `ScrollRestoration`, `useNavigation`) is the same: page-router.test.ts runs random journeys
 * through both and compares every state they publish.
 *
 * Not here, and refused where it could be asked for: paths relative to a route ("../x"). Links and
 * `navigate` take a path from the root, or only a query or hash for the page that is open.
 */
import { createElement } from "react";
import {
  IDLE_BLOCKER,
  IDLE_NAVIGATION,
  UNSAFE_createBrowserHistory as createBrowserHistory,
  UNSAFE_createHashHistory as createHashHistory,
  createPath,
  matchRoutes,
  parsePath,
  resolvePath,
} from "react-router";
import type { Blocker, BlockerFunction, DataRouteMatch, DataRouteObject, DataRouter, Location, RouteObject, RouterNavigateOptions, RouterState, To } from "react-router";

type History = ReturnType<typeof createBrowserHistory>;
type Action = RouterState["historyAction"];
/** What of the library's router is used: by its provider and hooks, and by this app. */
export type PageRouter = Pick<
  DataRouter,
  "basename" | "state" | "routes" | "manifest" | "window" | "initialize" | "subscribe" | "enableScrollRestoration" | "navigate" | "createHref" | "createURL" | "encodeLocation" | "getBlocker" | "deleteBlocker" | "dispose"
>;

const POP = "POP" as Action;
const PUSH = "PUSH" as Action;
const REPLACE = "REPLACE" as Action;

/** The route objects the provider draws: numbered, with elements made once. */
function dataRoutes(routes: RouteObject[], manifest: DataRouter["manifest"], parent = ""): DataRouteObject[] {
  return routes.map(({ Component, ErrorBoundary, HydrateFallback, children, ...route }, index) => {
    const id = parent + index;
    const made = {
      ...route,
      id,
      ...(Component && { element: createElement(Component) }),
      ...(ErrorBoundary && { errorElement: createElement(ErrorBoundary) }),
      ...(HydrateFallback && { hydrateFallbackElement: createElement(HydrateFallback) }),
      ...(children && { children: dataRoutes(children, manifest, `${id}-`) }),
    } as DataRouteObject;
    manifest[id] = made;
    return made;
  });
}

const loading = new WeakMap<DataRouteObject, Promise<void>>();
/** Fetches a page's code and puts it in its route; once, however many navigations wait for it. */
function loadCode(route: DataRouteObject): Promise<void> | undefined {
  const { lazy } = route;
  if (typeof lazy !== "function") return undefined;
  let code = loading.get(route);
  if (!code) {
    code = (async () => {
      const { Component } = (await lazy()) as Pick<RouteObject, "Component">;
      route.element = Component && createElement(Component);
      delete route.lazy;
    })();
    loading.set(route, code);
  }
  return code;
}

/** The path `to` names, seen from the page that is open. */
function target(to: To | null, from: Location): ReturnType<typeof resolvePath> {
  const { pathname, search, hash } = typeof to === "string" ? parsePath(to) : (to ?? {});
  if (pathname !== undefined && !pathname.startsWith("/")) throw new Error(`Not a path from the root: ${pathname}`);
  const path = resolvePath({ pathname, search, hash }, from.pathname);
  if (pathname && pathname !== "/" && pathname.endsWith("/") && !path.pathname.endsWith("/")) path.pathname += "/";
  return path;
}

export function createPageRouter(routes: RouteObject[], history: History): PageRouter {
  const manifest: DataRouter["manifest"] = {};
  const pages = dataRoutes(routes, manifest);
  const match = (location: Location): DataRouteMatch[] => {
    const found = matchRoutes(pages, location) as DataRouteMatch[] | null;
    if (!found) throw new Error(`No route for ${location.pathname}`); // the table ends with "*"
    return found;
  };
  const needsCode = (matches: DataRouteMatch[]) => matches.some((m) => m.route.lazy);

  const subscribers = new Set<Parameters<DataRouter["subscribe"]>[0]>();
  const blockerFunctions = new Map<string, BlockerFunction>();
  let positions: Record<string, number> | null = null;
  let scrollY: (() => number) | null = null;
  let firstScrollRestored = false;
  /** Counts navigations: one that a later one overtook is dropped. */
  let latest = 0;
  /** Settles `navigate(-1)` once the browser has gone back and the page is open. */
  let popDone: (() => void) | undefined;
  /** The browser's answer to undoing a blocked "back" is not a navigation. */
  let onUndone: (() => void) | undefined;
  let unlisten: (() => void) | undefined;

  const location = history.location;
  const matches = match(location);
  const initialized = !needsCode(matches);
  let state: RouterState = {
    historyAction: history.action,
    location,
    matches,
    initialized,
    renderFallback: !initialized,
    navigation: IDLE_NAVIGATION,
    restoreScrollPosition: null,
    preventScrollReset: false,
    revalidation: "idle",
    loaderData: {},
    actionData: null,
    errors: null,
    fetchers: new Map(),
    blockers: new Map(),
  };

  function update(changes: Partial<RouterState>, flushSync = false): void {
    state = { ...state, ...changes };
    for (const fn of [...subscribers]) fn(state, { deletedFetchers: [], newErrors: null, viewTransitionOpts: undefined, flushSync });
  }

  const settlePop = () => {
    popDone?.();
    popDone = undefined;
  };

  function complete(action: Action, location: Location, matches: DataRouteMatch[], preventScrollReset: boolean, flushSync: boolean): void {
    if (action === PUSH) history.push(location, location.state);
    else if (action === REPLACE) history.replace(location, location.state);
    update(
      {
        historyAction: action,
        location,
        matches,
        initialized: true,
        renderFallback: false,
        navigation: IDLE_NAVIGATION,
        restoreScrollPosition: positions?.[location.key] ?? null,
        preventScrollReset,
        blockers: new Map([...state.blockers.keys()].map((key) => [key, IDLE_BLOCKER])),
      },
      flushSync,
    );
    settlePop();
  }

  /** Opens the page at `location`. The one on screen stays until the code of the next is here. */
  async function start(action: Action, location: Location, { preventScrollReset = false, flushSync = false, first = false } = {}): Promise<void> {
    const mine = ++latest;
    if (positions && scrollY) positions[state.location.key] = scrollY();
    const matches = match(location);
    if (needsCode(matches)) {
      if (!first) update({ navigation: { ...IDLE_NAVIGATION, state: "loading", location, matches, historyAction: action } as RouterState["navigation"] }, flushSync);
      await Promise.all(matches.map((m) => loadCode(m.route)));
      if (mine !== latest) return;
      flushSync = false; // that was for the answer to the tap, which the loading bar gave
    }
    complete(action, location, matches, preventScrollReset, flushSync);
  }

  const setBlocker = (key: string, blocker: Blocker) => update({ blockers: new Map(state.blockers).set(key, blocker) });
  /** The newest blocker's key, when it objects to this step. */
  function objection(historyAction: Action, nextLocation: Location): string | undefined {
    const [key, objects] = [...blockerFunctions].at(-1) ?? [];
    if (key === undefined || state.blockers.get(key)?.state === "proceeding") return undefined;
    return objects?.({ currentLocation: state.location, nextLocation, historyAction }) ? key : undefined;
  }
  const block = (key: string, location: Location, goOn: () => void) =>
    setBlocker(key, {
      state: "blocked",
      location,
      proceed() {
        setBlocker(key, { state: "proceeding", proceed: undefined, reset: undefined, location });
        goOn();
      },
      reset: () => setBlocker(key, IDLE_BLOCKER),
    });

  async function navigate(to: number | To | null, opts: RouterNavigateOptions = {}): Promise<void> {
    settlePop();
    if (typeof to === "number") {
      const done = new Promise<void>((resolve) => (popDone = resolve));
      history.go(to);
      return done;
    }
    const path = target(to, state.location);
    const next: Location = {
      ...path,
      ...history.encodeLocation(path),
      state: opts.state ?? null,
      key: Math.random().toString(36).substring(2, 10),
      mask: undefined,
    };
    // The address may come from a message or an alert. Never out of this app.
    const here = history.createURL("/").origin;
    for (const url of [typeof to === "string" ? to : createPath(to ?? path), history.createHref(next)]) if (new URL(url, history.createURL("/")).origin !== here) throw new Error("External navigation is not allowed");
    const action = opts.replace === true ? REPLACE : PUSH;
    const blocker = objection(action, next);
    if (blocker !== undefined) return block(blocker, next, () => void navigate(to, opts));
    await start(action, next, opts);
  }

  const router: PageRouter = {
    basename: "/",
    window: typeof window === "undefined" ? undefined : window,
    routes: pages,
    manifest,
    get state() {
      return state;
    },
    initialize() {
      unlisten = history.listen(({ action, location, delta }) => {
        if (onUndone) {
          onUndone();
          onUndone = undefined;
          return;
        }
        // No delta: the entry is not one of ours (an address typed by hand), so it cannot be undone.
        const blocker = delta == null ? undefined : objection(action, location);
        if (delta != null && blocker !== undefined) {
          const undone = new Promise<void>((resolve) => (onUndone = resolve));
          history.go(-delta);
          block(blocker, location, () => void undone.then(() => history.go(delta)));
          settlePop();
          return;
        }
        void start(action, location);
      });
      if (!state.initialized) void start(POP, state.location, { first: true });
      return router as DataRouter;
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => void subscribers.delete(fn);
    },
    enableScrollRestoration(saved, getPosition) {
      positions = saved;
      scrollY = getPosition;
      if (!firstScrollRestored && state.navigation === IDLE_NAVIGATION) {
        firstScrollRestored = true;
        const y = saved[state.location.key];
        if (y !== undefined) update({ restoreScrollPosition: y });
      }
      return () => {
        positions = scrollY = null;
      };
    },
    navigate: navigate as DataRouter["navigate"],
    createHref: (to) => history.createHref(to),
    createURL: (to) => history.createURL(to),
    encodeLocation: (to) => history.encodeLocation(to),
    getBlocker(key, fn) {
      blockerFunctions.set(key, fn);
      return state.blockers.get(key) ?? IDLE_BLOCKER;
    },
    deleteBlocker(key) {
      state.blockers.delete(key);
      blockerFunctions.delete(key);
    },
    dispose() {
      unlisten?.();
      subscribers.clear();
      latest++;
    },
  };
  return router;
}

/** The app's router, started. `hash`: the demo, a static site, keeps the page in the address's hash. */
export const startPageRouter = (routes: RouteObject[], hash: boolean): DataRouter =>
  createPageRouter(routes, (hash ? createHashHistory : createBrowserHistory)({ window })).initialize();
