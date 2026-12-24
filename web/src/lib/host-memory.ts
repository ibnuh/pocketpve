/** What the main screens of each host last showed, so switching back draws them at once
 *  instead of placeholders.
 *
 *  Only answers listed in SCREENS are kept: the read-only data behind Home, Guests, Storage,
 *  Tasks, Node and Backups. Anything else (a guest's configuration, a check in progress) is
 *  read afresh after a switch, so a screen added later is safe without being listed. An answer
 *  that is brought back counts as outdated: the screen shows it and asks again right away.
 *
 *  In memory only, and dropped with the rest of the cache on sign-out and app lock. */
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { forgetAlertCounts } from "./alert-memory.ts";
import { forgetDrafts } from "./drafts.ts";
import { forgetGuestCounts } from "./guest-counts.ts";

/** As long as React Query keeps an unused answer of the selected host (`gcTime`). */
export const MEMORY_MS = 10 * 60_000;

/** "*" stands for any one part: the node, a period, a filter. */
const SCREENS: readonly (readonly string[])[] = [
  ["pve", "cluster", "resources"],
  ["pve", "cluster", "tasks"],
  ["pve", "cluster", "status"],
  ["pve", "cluster", "options"],
  ["pve", "cluster", "backup"],
  ["pve", "cluster", "backup-info", "not-backed-up"],
  ["pve", "nodes", "*", "status"],
  ["pve", "nodes", "*", "rrddata", "hour"],
  ["pve", "nodes", "*", "storage"],
  ["pve", "nodes", "*", "tasks", "history", "*", "*", "*", "first"],
  ["pve", "nodes", "*", "apt", "update"],
  ["pve", "nodes", "*", "certificates", "info"],
  ["pve", "nodes", "*", "subscription"],
  ["pve", "node", "*", "config"],
  ["host", "sensors"],
  ["host", "reboot-required"],
  ["host", "forecast", "storage"],
  ["host", "backups", "*"],
  ["host", "backup-tests"],
];

/** `useNodeGet` ends its keys with the request's parameters: `{}` when there are none. */
const isEmptyParams = (part: unknown) => typeof part === "object" && part !== null && Object.keys(part).length === 0;

export function isScreenKey(key: QueryKey): boolean {
  const parts = isEmptyParams(key.at(-1)) ? key.slice(0, -1) : key;
  return SCREENS.some((s) => s.length === parts.length && s.every((part, i) => part === "*" || part === parts[i]));
}

interface Answer {
  queryKey: QueryKey;
  data: unknown;
  /** When it was read (ms). */
  at: number;
}

const memory = new Map<string, Map<string, Answer>>();
/** Changes when everything is forgotten: a read started before that must not be kept after it. */
let generation = 0;
export const memoryGeneration = (): number => generation;

/** Taken before a request: says afterwards whether its answer may still go in the cache, which
 *  it may not once the app was locked or signed out meanwhile. */
export function sameSession(): () => boolean {
  const started = generation;
  return () => started === generation;
}

/** Keeps one answer of a host, unless a newer one is there. */
export function keepAnswer(host: string, queryKey: QueryKey, data: unknown, at: number): void {
  const answers = memory.get(host) ?? new Map<string, Answer>();
  memory.set(host, answers);
  const id = JSON.stringify(queryKey);
  if ((answers.get(id)?.at ?? 0) <= at) answers.set(id, { queryKey, data, at });
}

/** Keeps what the cache holds of the screens of `host`, the host selected until now. */
export function rememberHost(client: QueryClient, host: string, now = Date.now()): void {
  for (const { queryKey, state } of client.getQueryCache().getAll())
    if (state.status === "success" && state.data !== undefined && isScreenKey(queryKey)) keepAnswer(host, queryKey, state.data, state.dataUpdatedAt);
  for (const answers of memory.values()) for (const [id, a] of answers) if (now - a.at >= MEMORY_MS) answers.delete(id);
}

/** Puts one answer in the cache as outdated: shown at once, read again by the screen using it. */
export function putOutdated(client: QueryClient, { queryKey, data, at }: Answer): void {
  client.setQueryData(queryKey, data, { updatedAt: at });
  void client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
}

/** Puts what is remembered of `host`, now the selected one, back in the cache. */
export function recallHost(client: QueryClient, host: string, now = Date.now()): void {
  for (const a of memory.get(host)?.values() ?? []) if (now - a.at < MEMORY_MS) putOutdated(client, a);
}

/** When this answer of a host was read, or 0. */
export const answerTime = (host: string, queryKey: QueryKey): number => memory.get(host)?.get(JSON.stringify(queryKey))?.at ?? 0;

export const forgetHost = (host: string): void => void memory.delete(host);

export function forgetHosts(): void {
  generation++;
  memory.clear();
  forgetDrafts();
  forgetAlertCounts();
  forgetGuestCounts();
}
