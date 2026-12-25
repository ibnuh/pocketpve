/** Service worker registration (production builds only).
 *
 *  Update flow: navigations are network-first inside the worker, so a reload gets the newest
 *  index.html. When the server takes longer than the worker waits, the cached shell is shown
 *  and the new one is stored for the next load. A changed sw.js is activated immediately (it
 *  only changes caching rules, never app code). A tab that is still running an old build and
 *  asks for a lazy chunk that no longer exists gets one automatic reload (see RouteError). */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: "none" })
      .then((reg) => {
        const activate = (worker: ServiceWorker | null) => {
          if (!worker) return;
          const ask = () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) worker.postMessage("skip-waiting");
          };
          ask();
          worker.addEventListener("statechange", ask);
        };
        activate(reg.waiting);
        reg.addEventListener("updatefound", () => activate(reg.installing));
        // Long-lived installed PWAs: look for a new worker when the app comes back.
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") void reg.update().catch(() => {});
        });
      })
      .catch(() => {
        /* the app works without it */
      });
  });
}

/** Ask the browser to check for a new build now. Resolves true when a reload is useful, and
 *  null when the server's page could not be read. */
export async function checkForUpdate(): Promise<boolean | null> {
  try {
    const res = await fetch(import.meta.env.BASE_URL, { cache: "no-store" });
    // A 5xx page or a proxy's error page lists none of our scripts: that is not an update.
    if (!res.ok || !(res.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) return null;
    const html = await res.text();
    const current = [...document.querySelectorAll<HTMLScriptElement>("script[src*='/assets/']")].map((s) =>
      new URL(s.src).pathname,
    );
    if (current.length === 0) return false; // dev server
    return !current.every((src) => html.includes(src));
  } catch {
    return null;
  }
}
