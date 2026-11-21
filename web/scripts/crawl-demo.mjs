// Visits every screen and tab of the demo build on each host and reports page errors,
// console errors and endpoints the mock backend does not know ("[demo] no mock").
//
//   pnpm build:demo && node web/scripts/crawl-demo.mjs --base=http://localhost:4173/demo/
//
// Options: --out=shots/demo-crawl (one screenshot per screen)
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const BASE = arg("base", "http://localhost:4173/demo/");
const OUT = arg("out", "shots/demo-crawl");
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

const browser = await chromium.launch({ executablePath: chromePath() });
const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const page = await context.newPage();
const issues = new Map();
const note = (k) => issues.set(k, (issues.get(k) ?? 0) + 1);
let where = "";
page.on("pageerror", (e) => note(`pageerror @${where}: ${e.message}`));
page.on("console", (m) => {
  if (m.type() === "error" || (m.type() === "warning" && m.text().includes("[demo]"))) note(`${m.type()} @${where}: ${m.text().slice(0, 200)}`);
});

const GUEST_TABS = ["summary", "metrics", "config", "firewall", "snapshots", "backups", "tasks"];
const NODE_TABS = ["overview", "metrics", "services", "disks", "network", "firewall", "updates", "logs", "cluster"];
const hosts = { home: { guests: ["qemu/100", "lxc/112", "qemu/104"], storages: ["local", "local-lvm", "backup-nas"] }, lab: { guests: ["qemu/202", "lxc/212"], storages: ["ceph-vm", "cephfs"] } };

async function visit(path, shot) {
  where = path;
  await page.goto(`${BASE}#${path}`);
  await page.waitForTimeout(1300);
  if (shot) await page.screenshot({ path: join(OUT, `${shot}.png`) });
}

await visit("/", "home");
for (const [host, h] of Object.entries(hosts)) {
  await page.evaluate((id) => localStorage.setItem("pocketpve.host", id), host);
  await page.reload();
  await visit("/", `${host}-home`);
  await visit("/guests", `${host}-guests`);
  for (const g of h.guests) for (const t of GUEST_TABS) await visit(`/guests/${g}?tab=${t}`, `${host}-${g.replace("/", "")}-${t}`);
  await visit("/storage", `${host}-storage`);
  for (const s of h.storages) await visit(`/storage/${s}`, `${host}-storage-${s}`);
  for (const t of NODE_TABS) await visit(`/node?tab=${t}`, `${host}-node-${t}`);
  await visit("/tasks", `${host}-tasks`);
  await visit("/storage/library/iso", `${host}-iso`);
  await visit("/storage/library/templates", `${host}-templates`);
  await visit("/backups", `${host}-backups`);
  await visit("/guests/new/ct", `${host}-new-ct`);
  await visit("/guests/new/vm", `${host}-new-vm`);
}
await visit("/alerts", "alerts");
await visit("/activity", "activity");
await visit("/settings", "settings");
await visit("/approvals", "approvals");
await visit("/console/node", "console-node");
await visit("/console/qemu/100", "console-vnc");

for (const [k, n] of issues) console.log(`${n}x ${k}`);
console.log(issues.size ? `${issues.size} distinct issues` : "no issues");
await browser.close();
