// Builds the demo and copies it, with the images the pages use, into a checkout of ibnuhx.com:
//
//   pnpm site:copy ../ibnuhx.com
//
// The pages themselves are kept there, in apps/pocketpve/public. Commit the result there, then
// check it with `node site/scripts/check.mjs --site=../ibnuhx.com/apps/pocketpve/public`.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "vite";

const target = resolve(process.argv[2] ?? "../ibnuhx.com", "apps", "pocketpve", "public");
if (!existsSync(join(target, "index.html"))) throw new Error(`${target}/index.html is missing: give the path of an ibnuhx.com checkout`);

const pages = ["index.html", "install/index.html"].map((p) => readFileSync(join(target, p), "utf8")).join("");
const images = [...new Set([...pages.matchAll(/\/pocketpve\/assets\/([\w./-]+)/g)].map((m) => m[1]))];
const missing = images.filter((f) => !existsSync(join("site", "assets", f)));
if (missing.length) throw new Error(`Not in site/assets: ${missing.join(", ")}`);

// Absolute addresses: ibnuhx.com serves /pocketpve/demo without a slash at the end.
await build({ mode: "demo", base: "/pocketpve/demo/", logLevel: "warn", build: { outDir: join(target, "demo"), emptyOutDir: true } });

rmSync(join(target, "assets"), { recursive: true, force: true });
mkdirSync(join(target, "assets", "screens"), { recursive: true });
for (const f of images) copyFileSync(join("site", "assets", f), join(target, "assets", f));
console.log(`Demo and ${images.length} images copied to ${target}`);
