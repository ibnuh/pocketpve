/** Loading ahead of need: the first screen's data at startup, and a screen's code on the
 *  press that precedes the tap. */
import { isCancelledError } from "@tanstack/react-query";
import type { QueryClient, QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { matchRoutes } from "react-router";
import type { RouteObject } from "react-router";
import { overviewQuery } from "./overview.ts";
import { hostsHint, queryClient, resourcesQuery } from "./queries.ts";

/** The app path in the address bar (the demo keeps it in the hash). */
function appPath(url: { pathname: string; hash: string }, hashRouter: boolean): string {
  return (hashRouter ? url.hash.slice(1).split(/[?#]/)[0] : url.pathname) || "/";
}

/**
 * Asks for the first screen's data next to `auth/me` instead of after it. The hooks use the
 * same query, so they find it in flight or done. Only with a remembered sign-in (a login
 * screen must not cause failing calls), and quietly: what a 401 or 423 means is for the
 * `me` answer to decide, which also drops this data when it must not be shown.
 */
export function startEarlyData(client: QueryClient = queryClient, path?: string): void {
  const hint = hostsHint();
  if (!hint) return;
  const at = path ?? appPath(window.location, !!import.meta.env.VITE_DEMO);
  if (at === "/console" || at.startsWith("/console/")) return;
  // Home opens on "All hosts" when there are several; most other screens read the resources.
  const query: { queryKey: QueryKey; queryFn: (context: QueryFunctionContext) => Promise<unknown> } =
    at === "/" && hint === "many" ? overviewQuery : resourcesQuery;
  client.fetchQuery({ ...query, retry: false, meta: { early: true } }).catch((error: unknown) => {
    // Leave no error behind: the screen asks again as if nothing had been sent.
    if (!isCancelledError(error)) void client.resetQueries({ queryKey: query.queryKey, exact: true });
  });
}

export type PageLoader = () => Promise<{ default: ComponentType }>;

/** The import behind `path` in a route table whose routes carry it as `handle`. None for the
 *  console (its terminal code is large) and for unknown paths. */
export function loaderFor(routes: RouteObject[], path: string): PageLoader | undefined {
  const route = matchRoutes(routes, path)?.at(-1)?.route;
  if (!route || route.path === "*" || route.path?.startsWith("console")) return undefined;
  return route.handle as PageLoader | undefined;
}

type Press = Pick<PointerEvent, "button" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

/** The app path a plain press on this link would navigate to in this tab, or null. */
export function linkPath(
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
  return appPath(url, hashRouter);
}

/** Calls `preload` as soon as a finger or button goes down on an in-app link. */
export function preloadOnPointerDown(preload: (path: string) => void): void {
  document.addEventListener(
    "pointerdown",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      // An SVG link's href is not a string.
      if (!link || typeof link.href !== "string") return;
      const path = linkPath(event, link, window.location, !!import.meta.env.VITE_DEMO);
      if (path) preload(path);
    },
    { capture: true, passive: true },
  );
}
