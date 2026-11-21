// End-to-end check of passkeys and authenticator codes in headless Chromium, with a CDP
// virtual authenticator standing in for the phone.
//
//   DATA_DIR=/tmp/pp-e2e PORT=8634 node --env-file=.env server/src/index.ts   (empty DATA_DIR!)
//   PORT=8634 pnpm exec vite --port 5194
//   node --env-file=.env web/scripts/e2e-auth.mjs --base=http://localhost:5194
//
// It adds a passkey, signs out and back in with it (button and autofill), enrols TOTP, signs
// in with password + code and with a recovery code, then removes what it made. Use a
// throwaway DATA_DIR: the run starts from "no passkey, no TOTP". Secrets are never printed.
// localhost is a secure context, so WebAuthn works over plain http there (not on 127.0.0.1).
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { totpCode, totpCounter } from "../../server/src/auth/totp.ts";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const BASE = arg("base", "http://localhost:5194");
const OUT = arg("shots", "");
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
const shot = async (page, name) => OUT && page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });

const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
// Pretends the browser has no passkey autofill (conditional UI) once `noAutofill` is set: the
// virtual authenticator answers an autofill request at once, which would sign in by itself.
// With `holdAutofill`, an autofill request stays pending (the user never picks a suggestion)
// until it is aborted, while dialog requests reach the authenticator as usual.
await context.addInitScript(() => {
  if (sessionStorage.getItem("noAutofill") && window.PublicKeyCredential)
    PublicKeyCredential.isConditionalMediationAvailable = async () => false;
  const get = navigator.credentials?.get?.bind(navigator.credentials);
  if (get)
    navigator.credentials.get = (options) => {
      if (options?.mediation !== "conditional" || !sessionStorage.getItem("holdAutofill")) return get(options);
      window.__autofillPending = (window.__autofillPending ?? 0) + 1;
      return new Promise((_, reject) =>
        options.signal?.addEventListener("abort", () => {
          window.__autofillPending--;
          reject(new DOMException("aborted", "AbortError"));
        }),
      );
    };
});
const page = await context.newPage();
page.on("pageerror", (e) => console.log(`page error: ${e.message}`));

const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable", { enableUI: false });
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  },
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
const security = async () => (await api("security")).body;
const signedIn = async () => (await api("auth/me")).body?.authenticated === true;

const passwordField = () => page.locator("#password");
async function signInWithPassword() {
  await passwordField().fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
async function signOut({ check = true } = {}) {
  await page.goto(`${BASE}/settings`);
  const loggedOut = page.waitForResponse((r) => r.url().endsWith("/api/auth/logout"));
  await page.getByRole("button", { name: "Sign out" }).click();
  await loggedOut;
  if (!check) return;
  await passwordField().waitFor();
  if (await signedIn()) throw new Error("still signed in after sign out");
}
async function waitSignedIn(timeout = 15_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await new Promise((r) => setTimeout(r, 250)))
    if (await signedIn().catch(() => false)) return;
  throw new Error("not signed in");
}
async function settingsSecurity() {
  await page.goto(`${BASE}/settings`);
  await page.getByRole("heading", { name: "Security" }).waitFor();
}
/** Waits for the next 30 s step, so a code is never refused as a replay of the last one. */
async function freshTotp(secret, lastStep) {
  while (totpCounter(Date.now()) <= lastStep) await new Promise((r) => setTimeout(r, 1000));
  return totpCode(secret);
}

try {
  // 1. Password sign-in, then add a passkey from Settings > Security.
  await page.goto(BASE);
  await passwordField().waitFor();
  await shot(page, "01-login");
  await signInWithPassword();
  await page.getByRole("link", { name: /settings/i }).first().waitFor({ timeout: 15_000 }).catch(() => {});
  if (!(await signedIn())) throw new Error("password sign-in failed");
  ok("password sign-in");
  const before = await security();
  if (before.passkeys.length || before.totp.enabled) throw new Error("DATA_DIR is not empty: use a throwaway one");

  await settingsSecurity();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.locator("#passkey-name").fill("E2E virtual key");
  await page.locator("#security-password").fill("not the password");
  await page.getByRole("button", { name: "Create passkey" }).click();
  await page.getByText("Wrong password.").waitFor();
  ok("adding a passkey refuses a wrong password");
  await page.locator("#security-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create passkey" }).click();
  await page.getByText("E2E virtual key").waitFor();
  await shot(page, "02-passkey-added");
  const afterAdd = await security();
  const pk = afterAdd.passkeys[0];
  if (afterAdd.passkeys.length !== 1 || pk.rpId !== "localhost" || pk.origin !== new URL(BASE).origin || pk.lastUsedAt !== null)
    throw new Error(`unexpected passkey list: ${JSON.stringify(afterAdd.passkeys)}`);
  ok("passkey added, bound to rpId localhost");
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  if (credentials.length !== 1 || !credentials[0].isResidentCredential) throw new Error("authenticator holds no discoverable credential");
  ok("the authenticator holds a discoverable credential");

  // 2. Conditional UI: on the login screen the autofill request is pending; the virtual
  //    authenticator answers it as soon as it starts, like a user picking the suggestion.
  await signOut({ check: false });
  await waitSignedIn();
  const viaAutofill = await security();
  if (viaAutofill.method !== "passkey" || !viaAutofill.passkeys[0].lastUsedAt) throw new Error("passkey session not recorded");
  ok("signed in through passkey autofill (conditional UI); session method is passkey, last used is set");

  // 3. Rename it.
  await settingsSecurity();
  await page.getByRole("button", { name: "Edit E2E virtual key" }).click();
  await page.locator("#passkey-rename").fill("Renamed key");
  await page.getByRole("button", { name: "Save name" }).click();
  await page.getByText("Renamed key").waitFor();
  ok("passkey renamed");

  // 3b. The button while an autofill request is pending, as on a real phone where the user
  //     ignores the suggestion: the button aborts it and opens the dialog.
  await page.evaluate(() => sessionStorage.setItem("holdAutofill", "1"));
  await signOut();
  await page.waitForFunction(() => window.__autofillPending === 1);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await waitSignedIn();
  await page.evaluate(() => sessionStorage.removeItem("holdAutofill"));
  ok("the passkey button works while an autofill request is pending");

  // 3c. An address that cannot carry a passkey (an IP) stays quiet: no error, no retry storm.
  //     (Cookies are per host name, so this page has no session.)
  const other = await context.newPage();
  let optionCalls = 0;
  other.on("request", (r) => r.url().endsWith("/api/auth/passkey/options") && optionCalls++);
  await other.goto(BASE.replace("localhost", "127.0.0.1"));
  await other.locator("#password").waitFor();
  await other.waitForTimeout(3000);
  const errorShown = await other.locator("#password").evaluate((el) => el.getAttribute("aria-invalid") === "true");
  if (optionCalls > 1 || errorShown) throw new Error(`autofill on an IP address: ${optionCalls} option requests, error shown: ${errorShown}`);
  await other.close();
  ok("on an IP address the autofill request fails quietly, once");

  // 4. Without autofill: the "Sign in with a passkey" button.
  await page.evaluate(() => sessionStorage.setItem("noAutofill", "1"));
  await signOut();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await waitSignedIn();
  if ((await security()).method !== "passkey") throw new Error("button sign-in did not make a passkey session");
  ok("signed in with the passkey button");

  // 5. Enrol TOTP.
  await settingsSecurity();
  await page.getByRole("button", { name: "Set up authenticator app" }).click();
  await page.locator("#security-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Continue" }).click();
  const secretButton = page.getByTestId("totp-secret");
  await secretButton.waitFor();
  await page.getByAltText("QR code for the authenticator app").waitFor();
  await shot(page, "03-totp-scan");
  const secret = (await secretButton.innerText()).replace(/\s/g, "");
  await page.locator("#totp-code").fill("000000");
  await page.getByRole("button", { name: "Turn on" }).click();
  await page.getByText("That code is not right").waitFor();
  ok("enrolment refuses a wrong code");
  const enrolStep = totpCounter(Date.now());
  await page.locator("#totp-code").fill(totpCode(secret));
  await page.getByRole("button", { name: "Turn on" }).click();
  const codesList = page.getByTestId("recovery-codes");
  await codesList.waitFor();
  const recoveryCodes = (await codesList.locator("li").allInnerTexts()).map((s) => s.trim());
  if (recoveryCodes.length !== 10) throw new Error(`expected 10 recovery codes, got ${recoveryCodes.length}`);
  await shot(page, "04-recovery-codes");
  await page.getByRole("button", { name: "I have saved them" }).click();
  const withTotp = await security();
  if (!withTotp.totp.enabled || withTotp.totp.recoveryCodesLeft !== 10 || withTotp.passwordLogin !== "password+totp")
    throw new Error("TOTP not enabled");
  ok("TOTP enrolled with 10 recovery codes");

  // 6. Password + TOTP.
  await signOut();
  await signInWithPassword();
  await page.locator("#code").waitFor();
  if (await signedIn()) throw new Error("password alone signed in while TOTP is on");
  ok("password alone asks for a code");
  await shot(page, "05-code-step");
  await page.locator("#code").fill(await freshTotp(secret, enrolStep));
  await page.getByRole("button", { name: "Verify" }).click();
  await waitSignedIn();
  if ((await security()).method !== "password+2fa") throw new Error("session method is not password+2fa");
  ok("signed in with password + TOTP");

  // 7. Password + recovery code; the same code a second time is refused.
  await signOut();
  await signInWithPassword();
  await page.locator("#code").fill(recoveryCodes[0].toUpperCase());
  await page.getByRole("button", { name: "Verify" }).click();
  await waitSignedIn();
  if ((await security()).totp.recoveryCodesLeft !== 9) throw new Error("recovery code not spent");
  ok("signed in with password + recovery code; 9 left");
  await signOut();
  await signInWithPassword();
  await page.locator("#code").fill(recoveryCodes[0]);
  await page.getByRole("button", { name: "Verify" }).click();
  await page.getByText("That code is not right.").waitFor();
  ok("a spent recovery code is refused");
  // Passkey sign-in skips the code.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await waitSignedIn();
  ok("passkey sign-in skips the TOTP code");

  // 8. Clean up through the UI: turn TOTP off, remove the passkey.
  await settingsSecurity();
  await shot(page, "06-security");
  await page.getByRole("button", { name: "Turn off" }).click();
  await page.locator("#security-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Turn off codes" }).click();
  await page.getByRole("button", { name: "Set up authenticator app" }).waitFor();
  await page.getByRole("button", { name: "Edit Renamed key" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.getByRole("button", { name: "Remove passkey" }).click();
  await page.locator("#root").getByText("Renamed key").waitFor({ state: "detached" });
  const after = await security();
  if (after.passkeys.length || after.totp.enabled) throw new Error("clean-up failed");
  if (!(await signedIn())) throw new Error("removing credentials ended the session");
  ok("TOTP turned off and passkey removed; the session stays signed in");
  console.log(`1..${step}`);
} catch (e) {
  await shot(page, "zz-failure");
  console.log(`not ok - ${e.message}`);
  console.log(`# at ${page.url()}; /api/auth/me says authenticated=${(await api("auth/me").catch(() => null))?.body?.authenticated}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
