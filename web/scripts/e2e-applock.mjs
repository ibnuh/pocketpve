// End-to-end check of OIDC sign-in and the app lock in headless Chromium, against the local
// mock provider (never a real one) and a CDP virtual authenticator for the passkey.
//
//   node scripts/oidc-mock.ts --port=8695 --interactive
//   DATA_DIR=data/scratch-e2e APP_ALLOWED_HOSTS=localhost OIDC_ISSUER=http://127.0.0.1:8695 \
//     OIDC_CLIENT_ID=pocketpve OIDC_CLIENT_SECRET=mock-secret OIDC_ALLOWED_EMAILS=alice@example.test \
//     OIDC_NAME=MockID node --env-file=.env server/src/index.ts       (empty DATA_DIR!)
//   PORT=<server port> pnpm exec vite --port 5225
//   node --env-file=.env web/scripts/e2e-applock.mjs --base=http://localhost:5225 [--shots=dir] [--quick]
//
// The provider runs on 127.0.0.1 and the app on localhost, and with --interactive it shows a
// "Continue" link like a real login form: the way back is a navigation started on another
// site, so the browser sends the Lax transaction cookie but not the Strict session cookie.
// --quick skips the two waits of a minute (idle lock, background lock). Secrets are never printed.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const BASE = arg("base", "http://localhost:5225");
const OUT = arg("shots", "");
const QUICK = process.argv.includes("--quick");
const PASSWORD = process.env.APP_PASSWORD;
if (!PASSWORD) throw new Error("APP_PASSWORD is not set (run with --env-file=.env)");

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  for (const d of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

let step = 0;
const ok = (what) => console.log(`ok ${++step} - ${what}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
// No passkey autofill on the login screen: the virtual authenticator would answer it at once.
await context.addInitScript(() => {
  if (window.PublicKeyCredential) PublicKeyCredential.isConditionalMediationAvailable = async () => false;
});
const page = await context.newPage();
page.on("pageerror", (e) => console.log(`page error: ${e.message}`));

/** Full-page shots at 390 and 412 px. */
async function shots(name) {
  if (!OUT) return;
  for (const width of [390, 412]) {
    await page.setViewportSize({ width, height: 844 });
    await sleep(300);
    await page.screenshot({ path: join(OUT, `${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable", { enableUI: false });
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

const api = (path, body) =>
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
const me = async () => (await api("auth/me")).body;
async function until(what, fn, timeout = 15_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) if (await fn().catch(() => false)) return;
  throw new Error(`timed out waiting for: ${what}`);
}
/** Through the provider: click its "Continue" link when it shows one. */
async function viaProvider() {
  const link = page.getByRole("link", { name: "Continue" });
  await until("at the provider or back", async () => page.url().startsWith(BASE) || (await link.count()) > 0);
  if (await link.count()) await link.click();
}
const lockScreen = () => page.getByRole("heading", { name: "PocketPVE is locked" });
async function settingsSecurity() {
  await page.goto(`${BASE}/settings`);
  await page.getByRole("heading", { name: "App lock" }).waitFor();
}
async function signOut() {
  await page.goto(`${BASE}/settings`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.locator("#password").waitFor();
}

try {
  // 1. The login screen offers the provider; sign in through it.
  await page.goto(BASE);
  const oidcButton = page.getByRole("button", { name: "Sign in with MockID" });
  await oidcButton.waitFor();
  await shots("01-login");
  await oidcButton.click();
  await viaProvider();
  await until("signed in through OIDC", async () => (await me()).authenticated === true);
  const sec = (await api("security")).body;
  if (sec.method !== "oidc" || sec.user !== "alice@example.test") throw new Error(`unexpected session: ${sec.method} ${sec.user}`);
  ok("signed in with OIDC; the session records method oidc and the user");
  const log = (await api("activity?limit=20")).body;
  if (!JSON.stringify(log).includes("alice@example.test")) throw new Error("the activity log does not name the OIDC user");
  ok("the activity log shows who signed in");

  // 2. Settings > Security: OIDC status and the app lock; add a passkey.
  await settingsSecurity();
  await page.getByText("Sign in with MockID").waitFor();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.locator("#passkey-name").fill("E2E lock key");
  await page.locator("#security-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create passkey" }).click();
  await page.getByText("E2E lock key").waitFor();
  ok("passkey added");
  await page.getByRole("radio", { name: "1", exact: true }).click();
  await page.getByRole("button", { name: "Lock now" }).waitFor();
  if ((await me()).lock?.minutes !== 1) throw new Error("the lock did not turn on");
  ok("app lock on (1 min), from the settings");
  await page.getByRole("heading", { name: "App lock" }).scrollIntoViewIfNeeded();
  await shots("02-security");

  // 3. Lock now: lock screen, and the server refuses the session.
  await page.getByRole("button", { name: "Lock now" }).click();
  await lockScreen().waitFor();
  if ((await api("security")).status !== 423 || (await api("overview")).status !== 423) throw new Error("the API still answers a locked session");
  const locked = await me();
  if (!locked.locked || locked.hosts) throw new Error("/me shows hosts while locked");
  ok("lock now: lock screen, 423 from the API, /me without hosts");
  await page.reload();
  await lockScreen().waitFor();
  ok("a reload stays locked (the server decides)");
  await page.getByRole("button", { name: "Unlock with a passkey" }).waitFor();
  await shots("03-locked");

  // 4. Unlock with the passkey.
  await page.getByRole("button", { name: "Unlock with a passkey" }).click();
  await until("unlocked", async () => (await api("security")).status === 200);
  ok("unlocked with the passkey (user verification)");

  // 5. Lock again; unlock with the password (a wrong one first).
  await page.goto(`${BASE}/settings`);
  await page.getByRole("button", { name: "Lock now" }).click();
  await page.locator("#unlock-password").fill("not the password at all");
  await page.getByRole("button", { name: "Unlock with password" }).click();
  await page.getByText("Wrong password.").waitFor();
  await page.locator("#unlock-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock with password" }).click();
  await until("unlocked", async () => (await api("security")).status === 200);
  ok("unlocked with the password, after a wrong one was refused");

  // 6. Lock again; unlock through the provider (fresh login asked for).
  await page.goto(`${BASE}/settings`);
  await page.getByRole("button", { name: "Lock now" }).click();
  await page.getByRole("button", { name: "Unlock with MockID" }).click();
  await viaProvider();
  await until("unlocked", async () => (await api("security")).status === 200);
  ok("unlocked through OIDC");

  // 7. Hidden: the screen is covered at once.
  await page.goto(`${BASE}/settings`);
  await page.getByRole("button", { name: "Lock now" }).waitFor();
  const covered = await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    const on = document.documentElement.hasAttribute("data-pp-cover");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    return on && !document.documentElement.hasAttribute("data-pp-cover");
  });
  if (!covered) throw new Error("the screen was not covered while hidden");
  ok("hidden: the screen is covered, and uncovered on return");

  if (!QUICK) {
    // 8. Idle while visible: no input for a minute locks (the client's part).
    await until("idle lock", async () => (await lockScreen().count()) > 0, 90_000);
    ok("idle for a minute: locked");
    await page.getByRole("button", { name: "Unlock with a passkey" }).click();
    await until("unlocked", async () => (await api("security")).status === 200);

    // 9. In the background (page frozen, no polls): the server locks it by itself.
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await sleep(65_000);
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    if ((await api("security")).status !== 423) throw new Error("the server did not lock a session that went quiet");
    await lockScreen().waitFor();
    ok("a minute in the background: the server answers 423 and the lock screen shows");
    await page.getByRole("button", { name: "Unlock with a passkey" }).click();
    await until("unlocked", async () => (await api("security")).status === 200);
  }

  // 10. A new sign-in on this device keeps the lock (stored preference), then turn it off.
  await signOut();
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await until("lock re-applied", async () => (await me()).lock?.minutes === 1);
  ok("signing in again on this device turns the lock back on");
  await settingsSecurity();
  await page.getByRole("radio", { name: "Off" }).click();
  await until("lock off", async () => (await me()).lock?.minutes === null);
  ok("lock turned off (verified recently, so no prompt)");

  // Clean up what this run made.
  const left = (await api("security")).body;
  for (const p of left.passkeys) await api(`security/passkeys/${encodeURIComponent(p.id)}/delete`, {});
  console.log(`\nall ${step} checks passed`);
} catch (e) {
  console.log(`not ok - ${e.message}`);
  if (OUT) await page.screenshot({ path: join(OUT, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
