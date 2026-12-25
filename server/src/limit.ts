// Imported by the web app too: keep it free of imports.

/**
 * At most `max` pieces of work at once; the rest wait their turn, first come first served.
 * Work whose `signal` aborts before its turn is never started and fails with the signal's reason.
 */
export function createLimit(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  const turn = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const go = () => {
        signal?.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(signal!.reason as Error);
      };
      signal?.addEventListener("abort", leave, { once: true });
      waiting.push(go);
    });
  return async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (active >= max) await turn(signal);
    else active++;
    try {
      return await work();
    } finally {
      // The slot goes straight to the next in line, so a newcomer cannot slip in between.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
