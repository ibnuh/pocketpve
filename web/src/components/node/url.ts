import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

/** The query as it is now. `setSearchParams(fn)` hands `fn` the params of the last
 *  render, so a write that lands right after another one (a typed filter flushed on blur,
 *  then the tap on a chip that caused the blur) would undo the first: merge onto this. */
export const latestParams = (): URLSearchParams =>
  new URLSearchParams(import.meta.env.VITE_DEMO ? window.location.hash.replace(/^[^?]*/, "") : window.location.search);

/** One piece of screen state kept in the URL query (tab, timeframe, filter): shareable
 *  and restored on back, without adding history entries or resetting scroll. The
 *  fallback value is never written to the URL. */
export function useUrlParam<T extends string = string>(
  key: string,
  fallback: T,
  allowed?: readonly T[],
): [T, (value: T, opts?: { drop?: string[] }) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get(key);
  const value = raw !== null && (!allowed || (allowed as readonly string[]).includes(raw)) ? (raw as T) : fallback;
  const set = useCallback(
    (next: T, opts?: { drop?: string[] }) => {
      setParams(
        () => {
          const p = latestParams();
          if (!next || next === fallback) p.delete(key);
          else p.set(key, next);
          for (const d of opts?.drop ?? []) p.delete(d);
          return p;
        },
        { replace: true, preventScrollReset: true },
      );
    },
    [setParams, key, fallback],
  );
  return [value, set];
}

/** Quiet period before typed text reaches the URL. */
export const URL_SYNC_MS = 300;

export interface UrlSync {
  /** The user typed `value`: write it once they pause for the quiet period. */
  change(value: string): void;
  /** Write a pending value now (blur, Enter). */
  flush(): void;
  /** Forget a pending value (unmount: never write into the next screen's URL). */
  cancel(): void;
  /** The URL now holds `value`. True when that came from elsewhere (back/forward, a
   *  link, a "clear filters" button) and the field should show it; false for the echo
   *  of our own write, which must not overwrite characters typed since. */
  observe(value: string): boolean;
}

/** The timer and echo bookkeeping of `useDebouncedUrlParam`, kept free of React so it can
 *  be tested with fake timers. `read` is the URL's current value, `write` replaces it. */
export function createUrlSync(read: () => string, write: (value: string) => void, delayMs = URL_SYNC_MS): UrlSync {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: string | undefined;
  let written: string | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  const flush = () => {
    const value = pending;
    cancel();
    if (value === undefined || value === read()) return;
    written = value;
    write(value);
  };
  return {
    change(value) {
      clearTimeout(timer);
      pending = value;
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel,
    observe(value) {
      const echo = written !== undefined && value === written;
      written = undefined;
      if (!echo) cancel();
      return !echo;
    },
  };
}

/** A text filter kept in the URL query (`?q=`) that the user types into. Writing the URL
 *  re-renders every location consumer (each visible `Link`, the whole shell), so the text
 *  lives in local state while typing and reaches the URL after `delayMs` of quiet, or at
 *  once through `flush` (wire it to the field's blur; Enter blurs `SearchInput`). The URL
 *  is read on mount, and a URL change from elsewhere (back/forward, a link) replaces the
 *  text. Filter with `useDeferredValue(value)`. */
export function useDebouncedUrlParam(key: string, delayMs = URL_SYNC_MS): [string, (value: string) => void, () => void] {
  const [url, setUrl] = useUrlParam<string>(key, "");
  const [text, setText] = useState(url);
  const latest = useRef({ url, setUrl });
  useLayoutEffect(() => {
    latest.current = { url, setUrl };
  });
  const [sync] = useState(() =>
    createUrlSync(
      () => latest.current.url,
      (v) => latest.current.setUrl(v),
      delayMs,
    ),
  );

  useLayoutEffect(() => {
    if (sync.observe(url)) setText(url);
  }, [sync, url]);
  useEffect(() => () => sync.cancel(), [sync]);

  const set = useCallback(
    (value: string) => {
      setText(value);
      sync.change(value);
    },
    [sync],
  );
  return [text, set, sync.flush];
}
