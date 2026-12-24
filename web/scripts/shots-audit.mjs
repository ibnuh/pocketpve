// Screenshots of every demo screen on phone and desktop, in dark and light, for design review.
//
//   pnpm build:demo && node web/scripts/shots-audit.mjs
//
// Options: --out=shots/audit  --site=<dir with demo/>  --only=<substring of a shot name>
//          --views=phone,tablet,desktop  --modes=dark,light  --full (whole page, not one screen)
//          --jobs=6 (screens open at once)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { arg, chromePath, serveDemoSite } from "./lib.mjs";

const OUT = arg("out", "shots/audit");
const ONLY = arg("only", "");
const FULL = !!arg("full", false);
const MODES = String(arg("modes", "dark,light")).split(",");
const VIEWS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  tablet: { viewport: { width: 900, height: 1100 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
const GUEST_TABS = ["summary", "metrics", "config", "firewall", "snapshots", "backups", "tasks"];
const NODE_TABS = ["overview", "metrics", "services", "disks", "network", "firewall", "updates", "logs", "cluster"];

/** [name, path, optional steps on the page] */
const SCREENS = [
  ["home-all", "/"],
  ["home-host", "/?view=host"],
  ["guests", "/guests"],
  ...GUEST_TABS.map((t) => [`ct-${t}`, `/guests/lxc/112?tab=${t}`]),
  ["vm-summary", "/guests/qemu/100"],
  ["vm-config", "/guests/qemu/100?tab=config"],
  ["vm-stopped", "/guests/qemu/104"],
  ["storage", "/storage"],
  ["storage-local", "/storage/local"],
  ["storage-backup", "/storage/backup-nas"],
  ["iso", "/storage/library/iso"],
  ["templates", "/storage/library/templates"],
  ...NODE_TABS.map((t) => [`node-${t}`, `/node?tab=${t}`]),
  ["tasks", "/tasks"],
  ["backups", "/backups"],
  ["new-ct", "/guests/new/ct"],
  ["new-vm", "/guests/new/vm"],
  ["alerts", "/alerts"],
  ["activity", "/activity"],
  ["approvals", "/approvals"],
  ["settings", "/settings"],
  ["settings-notifications", "/settings?section=notifications"],
  ["settings-security", "/settings?section=security"],
  ["settings-connection", "/settings?section=connection"],
  ["console-node", "/console/node"],
  ["not-found", "/nope"],
  ["sheet-guest-actions", "/guests/lxc/112", async (p) => p.getByRole("button", { name: /actions|more/i }).first().click()],
  ["sheet-host-picker", "/guests", async (p) => p.getByRole("button", { name: /switch host/i }).first().click()],
  ["sheet-new-guest", "/guests", async (p) => p.getByRole("button", { name: /^(new|create)/i }).first().click()],
  ["palette", "/", async (p) => p.keyboard.press("Control+k")],
];

const { origin, close } = await serveDemoSite();
const browser = await chromium.launch({ executablePath: chromePath() });
const jobs = [];
for (const view of String(arg("views", "phone,desktop")).split(",")) {
  for (const mode of MODES) {
    mkdirSync(join(OUT, `${view}-${mode}`), { recursive: true });
    for (const [name, path, steps] of SCREENS) if (!ONLY || name.includes(ONLY)) jobs.push({ view, mode, name, path, steps });
  }
}

// Each shot gets its own context, so screens never share state and can run side by side.
async function shoot({ view, mode, name, path, steps }) {
  const context = await browser.newContext({ ...VIEWS[view], colorScheme: mode });
  context.setDefaultTimeout(4000);
  try {
    await context.addInitScript((m) => localStorage.setItem("pp-theme", m), mode);
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log(`pageerror ${view}-${mode} ${name}: ${e.message}`));
    await page.goto(`${origin}/demo/#${path}`, { timeout: 15000 });
    await page.waitForTimeout(1600);
    if (steps) {
      await steps(page);
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: join(OUT, `${view}-${mode}`, `${name}.png`), fullPage: FULL, timeout: 15000 });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) console.log(`overflow ${view}-${mode} ${name}: ${wide}px`);
  } catch (e) {
    console.log(`skipped ${view}-${mode} ${name}: ${String(e.message).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}
await Promise.all(
  Array.from({ length: Number(arg("jobs", 6)) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await shoot(job);
  }),
);
await browser.close();
close();
