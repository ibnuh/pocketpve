/** Reading a screen's data before it opens, so that it opens filled in instead of on
 *  placeholders. A page module says what it reads first by exporting `reads`.
 *
 *  - On the press that precedes the tap: whatever that link's screen reads.
 *  - Quietly, once the current screen has its data: the screens of the nav bar. */
import { focusManager } from "@tanstack/react-query";
import type { QueryClient, QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import type { Params } from "react-router";
import { onHostChange } from "./host.ts";
import { queryClient, selectedHostId } from "./queries.ts";

/** One query, as the hook that shows it asks for it: same key, same request. */
export interface Read {
  queryKey: QueryKey;
  queryFn: (context: QueryFunctionContext) => Promise<unknown>;
  /** Only `false` is worth saying: a request that is expected to fail at times. */
  retry?: false;
}
export type Reads = readonly (Read | false | null | undefined)[];

/** The `reads` export of a page module: what the screen at this address asks for first. */
export type PageReads = (at: { params: Readonly<Params<string>>; search: URLSearchParams }) => Reads;

/** Answers younger than this are not asked for again on a press ... */
const PRESS_FRESH_MS = 10_000;
/** ... and in the background. */
const QUIET_FRESH_MS = 4 * 60_000;
/** Inside React Query's `gcTime`, which drops an answer no screen has shown for 10 minutes. */
const QUIET_EVERY_MS = 5 * 60_000;
/** A browser has few connections to one server, and the screen in use comes first. */
const QUIET_LANES = 2;
/** No request may have moved for this long. */
const QUIET_MS = 500;

const wanted = (reads: Reads): Read[] => reads.filter((r): r is Read => !!r);

/** For the screen that is about to open. A failure is the screen's to report: it asks again. */
export function readNow(reads: Reads, client: QueryClient = queryClient): void {
  for (const read of wanted(reads)) void client.prefetchQuery({ ...read, staleTime: PRESS_FRESH_MS });
}

/** For a screen that may open later: few at a time, one try, and not for another host than the
 *  one selected when it started. */
export async function readQuietly(reads: Reads, client: QueryClient = queryClient): Promise<void> {
  const host = selectedHostId(client);
  const queue = wanted(reads);
  const lane = async () => {
    for (let read = queue.shift(); read; read = queue.shift()) {
      if (!host || selectedHostId(client) !== host) return;
      await client.prefetchQuery({ ...read, staleTime: QUIET_FRESH_MS, retry: false });
    }
  };
  await Promise.all(Array.from({ length: QUIET_LANES }, lane));
}

export const whenIdle = (fn: () => void) => ("requestIdleCallback" in window ? window.requestIdleCallback(fn, { timeout: 4000 }) : setTimeout(fn, 1500));

/** Runs `fn` once data is on screen and no request has moved for a moment. The `load` event is
 *  too early for more: over HTTP/1.1 it would take the connections the data needs. Returns the
 *  function that calls it off. */
function whenQuiet(fn: () => void): () => void {
  const cache = queryClient.getQueryCache();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    if (queryClient.isFetching() || !cache.getAll().some((q) => q.queryKey[0] !== "me" && q.state.data !== undefined)) return;
    stop();
    whenIdle(fn);
  };
  const off = cache.subscribe(() => {
    clearTimeout(timer);
    timer = setTimeout(check, QUIET_MS);
  });
  const stop = () => {
    clearTimeout(timer);
    off();
  };
  return stop;
}

/** Loads a page's code and hands its reads to `read`. Never rejects. */
export type LoadPage = (href: string, read: (reads: Reads) => void | Promise<void>) => Promise<void>;

/** The nav bar, and a guest: the code of the screens opened most, and what they show. */
const SCREENS = ["/guests", "/storage", "/tasks", "/node", "/guests/qemu/0"];

/** Keeps those screens ready to open filled in, for the selected host, while the app is used. */
export function keepScreensReady(load: LoadPage): void {
  // The user asked to save data: only a press loads ahead.
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
  let callOff = () => {};
  const run = () => {
    callOff();
    callOff = whenQuiet(() => {
      void (async () => {
        for (const href of SCREENS) await load(href, readQuietly);
      })();
    });
  };
  run();
  onHostChange(run);
  focusManager.subscribe((focused) => focused && run());
  setInterval(() => focusManager.isFocused() && run(), QUIET_EVERY_MS);
}
