// Visits every screen and tab of the demo build on each host and reports page errors,
// console errors and endpoints the mock backend does not know ("[demo] no mock").
//
//   pnpm build:demo && node web/scripts/crawl-demo.mjs --base=http://localhost:4173/demo/
//
// Options: --out=shots/demo-crawl (one screenshot per screen)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { arg, chromePath } from "./lib.mjs";

const BASE = arg("base", "http://localhost:4173/demo/");
const OUT = arg("out", "shots/demo-crawl");
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: chromePath() });
const issues = new Map();
const note = (k) => issues.set(k, (issues.get(k) ?? 0) + 1);

const GUEST_TABS = ["summary", "metrics", "config", "firewall", "snapshots", "backups", "tasks"];
const NODE_TABS = ["overview", "metrics", "services", "disks", "network", "firewall", "updates", "logs", "cluster"];
const hosts = { home: { guests: ["qemu/100", "lxc/112", "qemu/104"], storages: ["local", "local-lvm", "backup-nas"] }, lab: { guests: ["qemu/202", "lxc/212"], storages: ["ceph-vm", "cephfs"] } };

/** Visits [path, screenshot name] pairs on one host, in a browser context (and demo) of its own. */
async function crawl(host, visits) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  let where = "";
  page.on("pageerror", (e) => note(`pageerror @${where}: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" || (m.type() === "warning" && m.text().includes("[demo]"))) note(`${m.type()} @${where}: ${m.text().slice(0, 200)}`);
  });
  const visit = async (path, shot) => {
    where = path;
    await page.goto(`${BASE}#${path}`);
    await page.waitForTimeout(1300);
    if (shot) await page.screenshot({ path: join(OUT, `${shot}.png`) });
  };
  await visit("/");
  await page.evaluate((id) => localStorage.setItem("pocketpve.host", id), host);
  await page.reload();
  for (const [path, shot] of visits) await visit(path, shot);
  await context.close();
}

const runs = [
  ["home", [["/", "home"], ["/alerts", "alerts"], ["/activity", "activity"], ["/settings", "settings"], ["/approvals", "approvals"], ["/console/node", "console-node"], ["/console/qemu/100", "console-vnc"]]],
];
for (const [host, h] of Object.entries(hosts)) {
  for (const g of h.guests) runs.push([host, GUEST_TABS.map((t) => [`/guests/${g}?tab=${t}`, `${host}-${g.replace("/", "")}-${t}`])]);
  runs.push([host, NODE_TABS.map((t) => [`/node?tab=${t}`, `${host}-node-${t}`])]);
  runs.push([host, [
    ["/", `${host}-home`], ["/guests", `${host}-guests`], ["/storage", `${host}-storage`], ...h.storages.map((s) => [`/storage/${s}`, `${host}-storage-${s}`]),
    ["/tasks", `${host}-tasks`], ["/storage/library/iso", `${host}-iso`], ["/storage/library/templates", `${host}-templates`], ["/backups", `${host}-backups`],
    ["/guests/new/ct", `${host}-new-ct`], ["/guests/new/vm", `${host}-new-vm`],
  ]]);
}
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let r = runs.shift(); r; r = runs.shift()) await crawl(...r);
}));

for (const [k, n] of issues) console.log(`${n}x ${k}`);
console.log(issues.size ? `${issues.size} distinct issues` : "no issues");
await browser.close();
