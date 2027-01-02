// Helpers shared by the browser scripts in web/scripts and site/scripts.
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logReader } from "../../server/src/log-read.ts";

/** `--name=value` (or a bare `--name`, which gives true) from the command line. */
export const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};

/** CHROME_PATH, or the newest Chromium Playwright downloaded. */
export function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

/** Chrome's arguments for a script that reads the terminal's text. With a GPU, or a driver that passes
 *  for one, the terminal is drawn on a canvas and `.xterm-rows` does not exist. */
export const TERMINAL_IN_DOM = ["--disable-3d-apis"];

export const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

/** Serves site/ (or `--site=<dir containing demo/>`) on a free localhost port with a plain
 *  static server: no SPA fallback, like GitHub Pages, under / and under /pocketpve/ to prove
 *  the demo works at any sub-path. */
export async function serveDemoSite() {
  const site = resolve(arg("site", fileURLToPath(new URL("../../site", import.meta.url))));
  if (!existsSync(join(site, "demo", "index.html"))) throw new Error(`${join(site, "demo")} is missing: run pnpm build:demo first`);
  const server = createServer((req, res) => {
    let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path.startsWith("/pocketpve/")) path = path.slice("/pocketpve".length);
    let file = normalize(join(site, path));
    if (!file.startsWith(site)) return void res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!existsSync(file)) return void res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Opens the app at `base` and signs in with APP_PASSWORD when the server asks for it. */
export async function signIn(page, base) {
  await page.goto(`${base}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 20_000 });
  if (await field.isVisible()) {
    const password = process.env.APP_PASSWORD;
    if (!password) throw new Error("APP_PASSWORD missing and the server asks for a password: run with node --env-file=.env");
    await field.fill(password);
    // exact: "Sign in with a passkey" also matches a substring "Sign in".
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 15_000 });
}

export const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** What `GET /api/host/log` answers to `url`, over Proxmox's own pages: `read(path, query)`. */
export async function openedLog(url, read) {
  const log = logReader(async (segments, query) => read(segments.join("/"), query), url.searchParams.get("path").split("/").map(decodeURIComponent), (name) => url.searchParams.get(name))();
  for (let text = ""; ; ) {
    const { done, value } = await log.next();
    if (value) text += `${JSON.stringify(value)}\n`;
    if (done) return { status: 200, contentType: "application/x-ndjson", body: text };
  }
}

/** Opens logs as the server does, from whatever this page or context answers for Proxmox's log pages.
 *  Call it after the script's own routes: the last one added is asked first. */
export const openLogsFromPages = (target) =>
  target.route("**/api/host/log?*", async (route) => {
    const page = route.request().frame();
    const body = await openedLog(new URL(route.request().url()), (path, query) =>
      page.evaluate(async (url) => {
        const res = await fetch(url);
        const data = await res.json();
        return { ok: res.ok, status: res.status, data, total: Number(res.headers.get("x-pve-total")) || undefined };
      }, `/api/pve/${path}?${query}`).then((page) => {
        if (!page.ok) throw Object.assign(new Error(page.data?.message), { answer: page });
        return page;
      }),
    ).catch((e) => {
      if (!e.answer) throw e;
      return { status: e.answer.status, contentType: "application/json", body: JSON.stringify(e.answer.data) };
    });
    return route.fulfill(body);
  });

export async function settle(page, ms = 600) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

/** The box of an element once it has stopped moving, on screen: a sheet that slides in takes its time on
 *  a busy machine, and a tap at coordinates read before that lands beside it. */
export async function stillBox(locator) {
  const handle = await locator.elementHandle();
  await handle.waitForElementState("stable");
  await locator.page().waitForFunction((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  }, handle);
  await handle.waitForElementState("stable");
  return handle.boundingBox();
}

/** The worker pid that marks a UPID as made up, so its status and log can be mocked. */
export const FAKE_PID = "0000FA4E";
export const fakeUpid = (node, type, id = "") =>
  `UPID:${node}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;

/** The request's JSON body, or undefined when it is not JSON. */
export function postBody(req) {
  try {
    return req.postDataJSON();
  } catch {
    return undefined;
  }
}

/** Sets the theme and the selected host before the app starts. */
export const pinThemeAndHost = (context, theme, host) =>
  context.addInitScript(
    ([theme, host]) => {
      try {
        localStorage.setItem("pp-theme", theme);
        localStorage.setItem("pocketpve.host", host);
      } catch {}
    },
    [theme, host],
  );

/** Makes the app think the server runs with READ_ONLY. */
export const readOnly = (page) =>
  page.route("**/api/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), readOnly: true } });
  });

/** A `check` that prints PASS or FAIL and keeps the failures in `problems`. */
export function checker() {
  const problems = [];
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
    if (!ok) problems.push(`${name}${detail ? `: ${detail}` : ""}`);
  };
  return { problems, check };
}

/** The names of the parts to run: all of them, those of --only=a,b, or all but those of --skip=a,b. */
export function chosenParts(parts) {
  const all = Object.keys(parts);
  const list = (name) => String(arg(name, "")).split(",").filter(Boolean);
  const [only, skip] = [list("only"), list("skip")];
  const unknown = [...only, ...skip].filter((p) => !all.includes(p));
  if (unknown.length) throw new Error(`no part ${unknown.join(", ")}; there are ${all.join(", ")}`);
  return (only.length ? only : all).filter((p) => !skip.includes(p));
}

/** A CDP authenticator standing in for the phone's passkey store. */
export async function virtualAuthenticator(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

/** Calls /api from inside the page, so the request carries its session cookie. */
export const pageApi = (page) => (path, body) =>
  page.evaluate(
    async ([path, body]) => {
      const res = await fetch(`/api/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "X-Requested-With": "pocketpve", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [path, body],
  );
