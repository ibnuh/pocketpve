/**
 * What the app still has of an answer it polls, so that the server sends only what changed
 * (server/src/delta.ts writes the patch, docs/app-api.md#polled-answers describes it).
 *
 * Kept on the cached data itself: when that leaves the cache (sign-out, lock, another host),
 * there is nothing left to ask about and the next read is a whole one.
 */
import { replaceEqualDeep } from "@tanstack/react-query";
import type { QueryFunctionContext } from "@tanstack/react-query";

export const PATCH = "pocketpve-patch";

export interface Held {
  /** The server's name for the value, its `ETag`. */
  tag: string;
  /** What the server sent, before the app changed anything in it. */
  value: unknown;
  /** The value it was patched from, until it is cached. */
  from?: unknown;
}

const answers = new WeakMap<object, Held>();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Remembers what `data`, as it is about to be cached, stands for. */
export function hold(data: unknown, held: Held | undefined): void {
  if (held && isObject(data)) answers.set(data, held);
}

export const heldOf = (data: unknown): Held | undefined => (isObject(data) ? answers.get(data) : undefined);

/** What the query being read has now. Not for a read of another host than the selected one. */
export const heldBy = ({ client, queryKey, meta }: QueryFunctionContext): Held | undefined =>
  meta?.host === undefined ? heldOf(client.getQueryData(queryKey)) : undefined;

/** `structuralSharing` of a polled query: React Query's own, and the result is still known. */
export function shareHeld(old: unknown, next: unknown): unknown {
  const held = heldOf(next);
  const patched = held?.from !== undefined && held.from === old;
  // Or each value would keep the one before it alive.
  delete held?.from;
  // A patch to what is cached shares everything it can already.
  if (patched) return next;
  const shared = replaceEqualDeep(old, next);
  // The app's changes are not in what the server is asked about.
  if (held && shared !== next) hold(shared, held.value === next ? { tag: held.tag, value: shared } : held);
  return shared;
}

/** `old` with the patch in it. Parts that did not change are the same objects, so nothing that
 *  depends only on those is compared, selected or drawn again. */
export function applyPatch(old: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  if (Array.isArray(patch)) return patch[0];
  const next = (Array.isArray(old) ? old.slice() : { ...(old as object) }) as Record<string, unknown>;
  for (const k in patch) next[k] = applyPatch(next[k], patch[k]);
  return next;
}
