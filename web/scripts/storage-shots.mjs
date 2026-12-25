// What the two storage screenshot scripts (downloads and OCI) share: a phone page behind the
// script's own request rail, the sign-in with its host check, and one screenshot per scene.
import { join } from "node:path";
import { pinThemeAndHost, readOnly, settle, signIn } from "./lib.mjs";

/** `install(page, state)` is the script's rail; it goes on each page before anything loads.
 *  `ignore` matches console errors that are expected. */
export function storageShots({ browser, base, out, host, install, problems, ignore }) {
  async function newPage(view, state) {
    const context = await browser.newContext({
      viewport: view.viewport,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: view.theme,
    });
    await pinThemeAndHost(context, view.theme, host);
    const page = await context.newPage();
    await install(page, state);
    page.on("pageerror", (e) => problems.push(`pageerror ${e.message}`));
    page.on("console", (m) => m.type() === "error" && !ignore?.test(m.text()) && problems.push(`console ${m.text()}`));
    return { context, page };
  }

  async function login(page) {
    await signIn(page, base);
    const pinned = await page.evaluate(() => localStorage.getItem("pocketpve.host"));
    if (pinned !== host) throw new Error(`host is not pinned to ${host}`);
  }

  async function shoot(view, scene) {
    const state = { mutations: [], taskRunning: !!scene.taskRunning, override: scene.override, refuse: !!scene.refuse };
    const { context, page } = await newPage(view, state);
    if (scene.readOnly) await readOnly(page);
    await login(page);
    await page.goto(`${base}${scene.path}`);
    await settle(page, 1200);
    if (scene.act) await scene.act(page);
    await settle(page, 700);
    await page.screenshot({ path: join(out, `${scene.name}-${view.suffix}.png`), fullPage: !!scene.full });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (overflow) problems.push(`${scene.name}-${view.suffix}: horizontal overflow`);
    if (state.mutations.length) console.log(`  ${scene.name}: intercepted ${state.mutations.join(" | ")}`);
    await context.close();
  }

  return { newPage, login, shoot };
}
