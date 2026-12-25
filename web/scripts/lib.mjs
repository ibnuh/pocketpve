// Helpers shared by the browser scripts in web/scripts and site/scripts.
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
