/* PocketPVE service worker (hand written, no build step).
 *
 * - /api/ is never touched: no respondWith, so the browser goes straight to the network.
 * - Navigations are network-first, so a new deploy is picked up on the next load and nobody
 *   is stranded on an old index.html. The cached shell answers when the network fails, or has
 *   not delivered the whole page within NAV_TIMEOUT_MS (a server that stalls behind a live
 *   link). A late page still replaces the cached shell, once its entry assets are cached.
 * - /assets/* are content-hashed by Vite: cache-first, capped (oldest entries dropped).
 * - Everything else same-origin (icons, manifest, theme.js): stale-while-revalidate.
 * - Web Push: `push` shows the alert ({ title, body, url }); tapping it focuses an open
 *   window and sends it to the url, or opens a new window there.
 *
 * Paths are relative to the worker's own directory (BASE), so the same file serves the app
 * at the root and the demo build under a sub-path.
 *
 * Bump VERSION only when this file's logic changes; app updates do not need it.
 */
const VERSION = "v5";
const SHELL = `pp-shell-${VERSION}`;
const ASSETS = `pp-assets-${VERSION}`;
const MAX_ASSETS = 120;
const NAV_TIMEOUT_MS = 2500;
/** "/" for the app, "/demo/" (or deeper) for the demo build. */
const BASE = new URL("./", self.location.href).pathname;
const SHELL_URLS = ["", "manifest.webmanifest", "theme.js", "icons/icon.svg", "icons/icon-192.png"].map((u) => BASE + u);

async function precache() {
  const shell = await caches.open(SHELL);
  await shell.addAll(SHELL_URLS.map((u) => new Request(u, { cache: "reload" })));
  // Precache the hashed entry assets referenced by the shell so first offline start works.
  const res = await shell.match(BASE, { ignoreVary: true });
  if (!res) return;
  await cacheEntryAssets(await res.text());
}

/** Caches the assets an index.html loads at startup. Resolves false when the server refused
 *  one, rejects when one could not be fetched: either way that page cannot start offline. */
async function cacheEntryAssets(html) {
  // Root-relative in the app ("/assets/…"), relative in the demo ("./assets/…").
  const urls = [...html.matchAll(/(?:src|href)="(?:\.\/|\/)?(assets\/[^"]+)"/g)].map((m) => BASE + m[1]);
  const assets = await caches.open(ASSETS);
  const cached = await Promise.all(
    urls.map(async (u) => {
      if (await assets.match(u, { ignoreVary: true })) return true;
      const r = await fetch(u);
      if (r.ok) await assets.put(u, r);
      return r.ok;
    }),
  );
  return cached.every(Boolean);
}

self.addEventListener("install", (event) => {
  event.waitUntil(precache());
  // No skipWaiting here: the page asks for it (see registerServiceWorker) so an update
  // never swaps code under a running session without a reload.
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL, ASSETS]);
      for (const name of await caches.keys()) {
        if (name.startsWith("pp-") && !keep.has(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") self.skipWaiting();
});

/** Only the SPA document may become the cached shell (not a manifest or image opened in a tab). */
const isShell = (res) => res.ok && res.type === "basic" && (res.headers.get("content-type") ?? "").includes("text/html");

/** `event.waitUntil` keeps the worker alive for cache writes that finish after the response. */
async function navigation(request, event) {
  const shell = await caches.open(SHELL);
  const cached = await shell.match(BASE, { ignoreVary: true });
  // Remembered here: the rebuilt response below no longer says it was "basic".
  let fromShell = false;
  // A shell is read to its end first: fetch resolves on the headers, and a body that stalls
  // must neither hang the page nor reach the cache.
  const network = fetch(request).then(async (res) => {
    if (!isShell(res)) return res;
    fromShell = true;
    return new Response(await res.arrayBuffer(), res);
  });
  let timer;
  const late = new Promise((resolve) => {
    // Nothing cached: only the network can answer, however long it takes.
    if (cached) timer = setTimeout(resolve, NAV_TIMEOUT_MS, "late");
  });
  let first;
  try {
    first = await Promise.race([network, late]);
  } catch {
    return cached ?? Response.error();
  } finally {
    clearTimeout(timer);
  }
  if (first !== "late") {
    if (fromShell) event.waitUntil(shell.put(BASE, first.clone()).catch(() => {}));
    return first;
  }
  // Refresh in the background. Nothing loads this page's assets now, so cache them before it
  // replaces the shell; if one fails, the old shell stays.
  event.waitUntil(
    network
      .then(async (res) => {
        if (!fromShell) return;
        if (await cacheEntryAssets(await res.clone().text())) await shell.put(BASE, res);
      })
      .catch(() => {}),
  );
  return cached;
}

async function hashedAsset(request) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) {
    // A full cache must not lose an answer that arrived.
    await cache.put(request, res.clone()).catch(() => {});
    // Hashed files from old deploys are never requested again: cap the cache, oldest first.
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
  }
  return res;
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(request, { ignoreVary: true });
  const fresh = fetch(request)
    .then((res) => {
      if (res.ok) return cache.put(request, res.clone()).then(() => res, () => res);
      return res;
    })
    .catch(() => undefined);
  // The revalidation outlives the response when the cached copy is served.
  event.waitUntil(fresh);
  return hit ?? (await fresh) ?? Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  // An explicit no-store request (the app's "Check for update") must reach the network
  // untouched: never answered from, nor written to, the worker's caches.
  if (request.cache === "no-store") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(BASE)) return;
  if (url.pathname.startsWith(BASE + "api/")) return; // network only, never cached
  if (url.pathname === BASE + "sw.js") return;

  if (request.mode === "navigate") event.respondWith(navigation(request, event));
  else if (url.pathname.startsWith(BASE + "assets/")) event.respondWith(hashedAsset(request));
  else event.respondWith(staleWhileRevalidate(request, event));
});

/* ------------------------------------------------------------------ Web Push */

/** Only paths inside this app, as the browser would read them (`/\host` and `/<tab>/host` lead
 *  out): a payload can never send a tap somewhere else. */
function safePath(url) {
  if (typeof url !== "string" || !url.startsWith("/")) return "/alerts";
  try {
    const u = new URL(url, self.location.origin);
    return u.origin === self.location.origin && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : "/alerts";
  } catch {
    return "/alerts";
  }
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title.slice(0, 120) : "PocketPVE";
  const body = typeof data.body === "string" ? data.body.slice(0, 400) : "";
  const url = safePath(data.url);
  // Always show something: browsers penalise (iOS revokes) pushes that show no notification.
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: BASE + "icons/icon-192.png",
      badge: BASE + "icons/badge-96.png",
      tag: url,
      renotify: true,
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safePath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (client) {
        await client.focus().catch(() => {});
        // The app routes it without a reload (see listenForNotificationClicks).
        client.postMessage({ type: "navigate", url });
        return;
      }
      await self.clients.openWindow(BASE === "/" ? url : `${BASE}#${url}`);
    })(),
  );
});

// The browser rotated the subscription: hand the new one to the server (same session cookie).
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const old = event.oldSubscription;
      const key = old && old.options && old.options.applicationServerKey;
      if (!key) return;
      const sub = event.newSubscription || (await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      await fetch(BASE + "api/alerts/push/subscription", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "pocketpve" },
        body: JSON.stringify(sub.toJSON()),
      });
    })().catch(() => {}),
  );
});
