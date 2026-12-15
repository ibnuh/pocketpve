/**
 * A small read-through cache for idempotent reads: concurrent reads of one key share one
 * fetch, and a result is reused while it is younger than what the caller accepts (`maxAgeMs`).
 * Bounded twice: entries older than `ttlMs` are dropped, and at most `maxEntries` are kept
 * (least recently used first out). Failures are never cached. `invalidate()` forgets
 * everything, including fetches still running: they answer their own callers but are not
 * stored, and the next read starts afresh (a write must not be followed by a pre-write read).
 */
export interface ReadCacheOptions {
  /** Most entries kept (default 32). */
  maxEntries?: number;
  /** Nothing older than this is kept, whatever a caller accepts (default 30 s). */
  ttlMs?: number;
  now?: () => number;
}

export interface ReadCache<T> {
  /**
   * The cached value when it is at most `maxAgeMs` old, else a (shared) fetch. With
   * `maxAgeMs` 0 nothing cached is used and, unless another caller accepts an age or an
   * older answer is stored for the key (which it then replaces), the result is not stored
   * either: concurrent identical reads are only de-duplicated.
   */
  get(key: string, maxAgeMs: number): Promise<T>;
  invalidate(): void;
  readonly size: number;
}

interface Flight<T> {
  promise: Promise<T>;
  /** Some caller accepts a cached answer, so the result is worth storing. */
  keep: boolean;
}

export function createReadCache<T>(fetch: (key: string) => Promise<T>, options: ReadCacheOptions = {}): ReadCache<T> {
  const { maxEntries = 32, ttlMs = 30_000, now = Date.now } = options;
  const entries = new Map<string, { at: number; value: T }>();
  const flights = new Map<string, Flight<T>>();
  let generation = 0;

  function store(key: string, value: T): void {
    const at = now();
    entries.delete(key);
    entries.set(key, { at, value });
    for (const [k, e] of entries) if (at - e.at > ttlMs) entries.delete(k);
    // Map order is insertion order, refreshed on every hit: the first key is the least recently used.
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
  }

  return {
    get(key, maxAgeMs) {
      const hit = entries.get(key);
      if (hit && maxAgeMs > 0 && now() - hit.at <= Math.min(maxAgeMs, ttlMs)) {
        entries.delete(key);
        entries.set(key, hit);
        return Promise.resolve(hit.value);
      }
      const running = flights.get(key);
      if (running) {
        running.keep ||= maxAgeMs > 0;
        return running.promise;
      }
      const gen = generation;
      const flight: Flight<T> = { keep: maxAgeMs > 0, promise: undefined as unknown as Promise<T> };
      flight.promise = fetch(key)
        .then((value) => {
          // A dedupe-only read still replaces an older stored answer: a later read that accepts
          // an age must never get back something older than what was already handed out.
          if (gen === generation && (flight.keep || entries.has(key))) store(key, value);
          return value;
        })
        .finally(() => {
          if (flights.get(key) === flight) flights.delete(key);
        });
      flights.set(key, flight);
      return flight.promise;
    },
    invalidate() {
      generation++;
      entries.clear();
      flights.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
