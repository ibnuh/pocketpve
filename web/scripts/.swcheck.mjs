import { chromium } from "playwright-core";
import { homedir } from "node:os";
import * as fx from "./fixtures.mjs";
const browser = await chromium.launch({ executablePath: `${homedir()}/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome` });
const json = (r, b, s = 200) => r.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
const mock = (ctx) => ctx.route("**/api/**", (route) => {
  const path = new URL(route.request().url()).pathname.replace("/api/", "");
  if (path === "auth/me") return json(route, fx.me);
  if (path === "pve/cluster/resources") return json(route, fx.resources());
  if (path.endsWith("/status")) return json(route, fx.nodeStatus);
  if (path.endsWith("/rrddata")) return json(route, fx.rrd());
  if (path === "pve/cluster/tasks") return json(route, fx.tasks());
  if (path === "host/sensors") return json(route, fx.sensors);
  return json(route, {}, 404);
});
const B = "http://localhost:4173";
const log = (page, tag) => { page.on("console", (m) => console.log(tag, m.type(), m.text().slice(0, 200))); page.on("pageerror", (e) => console.log(tag, "pageerror", e.message.slice(0, 200))); page.on("requestfailed", (r) => console.log(tag, "failed", r.url().replace(B, ""), r.failure()?.errorText)); };
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }); await mock(ctx);
  const page = await ctx.newPage();
  await page.goto(B + "/"); await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
  await page.getByText("Top consumers").waitFor(); await page.waitForTimeout(800);
  log(page, "[a]");
  await ctx.setOffline(true);
  await page.reload().catch((e) => console.log("reload err", e.message.slice(0, 100))); await page.waitForTimeout(4000);
  console.log("offline:", (await page.content()).length, (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 110));
  await page.screenshot({ path: "shots/offline-shell.png" });
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" }); await mock(ctx);
  const page = await ctx.newPage(); let loads = 0; page.on("load", () => loads++);
  await page.goto(B + "/"); await page.getByText("Top consumers").waitFor();
  log(page, "[b]");
  await ctx.route("**/assets/GuestList-*.js", (r) => r.fulfill({ status: 404, contentType: "text/html", body: "<html></html>" }));
  await page.getByRole("link", { name: "Guests", exact: true }).click(); await page.waitForTimeout(4000);
  await page.screenshot({ path: "shots/chunk-error.png" });
  console.log("loads:", loads, "| url:", page.url().replace(B, ""), "|", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 120), "| key:", await page.evaluate(() => sessionStorage.getItem("pp-chunk-reload")));
  await ctx.close();
}
await browser.close();
