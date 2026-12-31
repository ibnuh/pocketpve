/** Loading ahead of need: the first screen's data at startup, and a screen's code and data on
 *  the press that precedes the tap. */
import { isCancelledError } from "@tanstack/react-query";
import type { QueryClient, QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { matchRoutes, parsePath } from "react-router";
import type { RouteObject } from "react-router";
import { readNow } from "./ahead.ts";
import type { LoadPage, PageReads } from "./ahead.ts";
import { overviewQuery } from "./overview.ts";
import { onTapStart } from "./press.ts";
import { currentSession, hostsHint, queryClient, resourcesQuery } from "./queries.ts";

/** The app path in the address bar (the demo keeps it in the hash). */
function appPath(url: { pathname: string; hash: string }, hashRouter: boolean): string {
  return (hashRouter ? url.hash.slice(1).split(/[?#]/)[0] : url.pathname) || "/";
}

/** The query of an app address, with its "?", or "". */
function appSearch(url: { search: string; hash: string }, hashRouter: boolean): string {
  return hashRouter ? (/\?[^#]*/.exec(url.hash)?.[0] ?? "") : url.search;
}

/**
 * Asks for the first screen's data next to `auth/me` instead of after it. The hooks use the
 * same query, so they find it in flight or done. Only with a remembered sign-in (a login
 * screen must not cause failing calls), and quietly: what a 401 or 423 means is for the
 * `me` answer to decide, which also drops this data when it must not be shown. Resolves once
 * the answer is there or has failed.
 */
export async function startEarlyData(client: QueryClient = queryClient, path?: string): Promise<void> {
  const hint = hostsHint();
  if (!hint) return;
  const at = path ?? appPath(window.location, !!import.meta.env.VITE_DEMO);
  if (at === "/console" || at.startsWith("/console/")) return;
  // Home opens on "All hosts" when there are several; most other screens read the resources.
  const query: { queryKey: QueryKey; queryFn: (context: QueryFunctionContext) => Promise<unknown> } =
    at === "/" && hint === "many" ? overviewQuery : resourcesQuery;
  await client.fetchQuery({ ...query, retry: false, meta: { early: true } }).catch((error: unknown) => {
    // Leave no error behind: the screen asks again as if nothing had been sent.
    if (!isCancelledError(error)) void client.resetQueries({ queryKey: query.queryKey, exact: true });
  });
}

/** Asks for the rest of what the first screen shows once its code is here, instead of after it has
 *  rendered, which takes a slow phone most of a second. `ready`: the session check and
 *  `startEarlyData`, which says for example on which node a guest is. */
export async function startScreenData(load: LoadPage, ready: Promise<unknown>, client: QueryClient = queryClient, href?: string): Promise<void> {
  await ready;
  if (!currentSession(client)) return;
  const hashRouter = !!import.meta.env.VITE_DEMO;
  await load(href ?? appPath(window.location, hashRouter) + appSearch(window.location, hashRouter), (reads) => readNow(reads, client));
}

/** A module of pages/: the screen, and optionally what it asks for first (lib/ahead.ts). */
export interface PageModule {
  default: ComponentType;
  reads?: PageReads;
}
export type PageLoader = () => Promise<PageModule>;

/** The page at an app address, in a route table whose routes carry its import as `handle`. None
 *  for the console (its terminal code is large) and for unknown paths. */
export function pageAt(routes: RouteObject[], href: string): ({ load: PageLoader } & Parameters<PageReads>[0]) | undefined {
  const match = matchRoutes(routes, href)?.at(-1);
  if (!match || match.route.path === "*" || match.route.path?.startsWith("console")) return undefined;
  return { load: match.route.handle as PageLoader, params: match.params, search: new URLSearchParams(parsePath(href).search) };
}

type Press = Pick<PointerEvent, "button" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

/** The app address (path and query) a plain press on this link would open in this tab, or null. */
export function linkHref(
  press: Press,
  link: { href: string; target: string },
  here: { origin: string; pathname: string },
  hashRouter: boolean,
): string | null {
  if (press.button !== 0 || press.ctrlKey || press.metaKey || press.shiftKey || press.altKey) return null;
  if (link.target && link.target !== "_self") return null;
  let url: URL;
  try {
    url = new URL(link.href);
  } catch {
    return null;
  }
  if (url.origin !== here.origin) return null;
  // With the hash router only a change of hash stays inside the app.
  if (hashRouter && (url.pathname !== here.pathname || !url.hash.startsWith("#/"))) return null;
  return appPath(url, hashRouter) + appSearch(url, hashRouter);
}

/** On an in-app link, calls `code` as soon as a finger or button goes down, and `data` once the
 *  press can be a tap: a finger that starts to scroll must not cause requests. */
export function preloadOnPointerDown(code: (href: string) => void, data: (href: string) => void): void {
  document.addEventListener(
    "pointerdown",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      // An SVG link's href is not a string.
      if (!link || typeof link.href !== "string") return;
      const href = linkHref(event, link, window.location, !!import.meta.env.VITE_DEMO);
      if (!href) return;
      code(href);
      onTapStart(event, () => data(href));
    },
    { capture: true, passive: true },
  );
}
