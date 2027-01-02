import type { Server } from "node:http";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { generateVAPIDKeys } from "web-push";
import { createAlerts, type Alerts } from "./alerts/service.ts";
import { Notifier } from "./alerts/channels/notifier.ts";
import { AlertStore } from "./alerts/store.ts";
import { Sessions } from "./auth/sessions.ts";
import { AuthStore } from "./auth/store.ts";
import { AgentStore } from "./agents/tokens.ts";
import { AppLock } from "./auth/applock.ts";
import { ActivityLog } from "./activity/log.ts";
import { createApp } from "./app.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { createConsoles } from "./console.ts";
import { createStorageForecasts } from "./forecast-service.ts";
import { createBackupCoverage } from "./backup-service.ts";
import { BackupSkipStore } from "./backup-skip-store.ts";
import { createRestoreTests } from "./restore-test-service.ts";
import { FileTestStore } from "./restore-test-store.ts";
import { createHostRegistry, makeHost, type Host } from "./hosts.ts";
import { createPve } from "./pve.ts";
import { createRebootCheck } from "./reboot.ts";
import { createSensors } from "./sensors.ts";
import { createTempHistory } from "./temp-history.ts";
import { UPGRADE_COMMAND, createShells, hasPython, sshShellCommand, type Shells } from "./shell.ts";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exit(1);
}

const python = config.hosts.some((h) => h.sshTarget) && hasPython();
const hosts = createHostRegistry(
  config.hosts.map((h): Host => {
    if (h.insecure && !h.ca && !h.fingerprint) {
      console.warn("**********************************************************************");
      console.warn(`* Host "${h.id}": the Proxmox TLS certificate is NOT verified (insecure).`);
      console.warn("* Anyone on the network path can read the API token.");
      console.warn("* Set PVE_CA_FILE or PVE_FINGERPRINT (caFile or fingerprint) instead.");
      console.warn("**********************************************************************");
    }
    const pve = createPve(h);
    const rebootRequired = createRebootCheck({ target: h.sshTarget, port: h.sshPort, name: h.id, pve });
    // The node shell runs over SSH on a local pseudo terminal, which needs python3 for the helper.
    // So does the upgrade terminal: one at a time per host, and it always runs the same fixed command.
    let shells: Shells | null = null;
    let upgrades: Shells | null = null;
    let ctUpgrades: Shells | null = null;
    if (h.sshTarget) {
      if (python) {
        shells = createShells({ command: sshShellCommand(h.sshTarget, h.sshPort) });
        upgrades = createShells({
          command: sshShellCommand(h.sshTarget, h.sshPort, UPGRADE_COMMAND),
          max: 1,
          name: "Upgrade",
          reportExit: UPGRADE_COMMAND,
          onEnd: () => rebootRequired.invalidate(),
        });
        // Also one at a time per host; which container is decided when the terminal opens.
        ctUpgrades = createShells({ max: 1, name: "Update" });
      } else console.warn(`${h.id}: python3 was not found: the node shell falls back to the Proxmox login prompt (termproxy) instead of SSH.`);
    }
    return makeHost(h, { pve, sensors: createSensors(h.sshTarget, undefined, h.sshPort), shells, upgrades, ctUpgrades, rebootRequired });
  }),
);
// The activity log needs a writable DATA_DIR too; without one it is off and the rest works.
let activity: ActivityLog | null = null;
if (config.activityLog) {
  try {
    activity = await ActivityLog.open(resolve(config.dataDir));
  } catch (e) {
    console.warn(`The activity log is off: cannot use DATA_DIR ${resolve(config.dataDir)}: ${(e as Error).message}`);
  }
}
// The app lock state is shared: the API and the consoles both refuse a locked session.
const lock = new AppLock();
// Signed-out sessions, shared the same way. A damaged file stops the server: starting without
// it would let signed-out cookies in again.
let sessions: Sessions;
try {
  sessions = await Sessions.open(resolve(config.dataDir), config.sessionKey, config.oidc !== null);
} catch (e) {
  console.error(`Cannot load signed-out sessions: ${(e as Error).message}`);
  process.exit(1);
}
const consoles = createConsoles(config, hosts, {}, activity, lock, sessions);

// Storage fill forecasts: kept in memory, shared by the alerts, the overview and the app.
const forecasts = createStorageForecasts();
// Backup coverage: cached per host, shared by the alerts and the Backups screen.
const skips = await BackupSkipStore.open(resolve(config.dataDir)).catch((e: Error) => {
  console.warn(`Backup warnings cannot be dismissed: ${e.message}`);
  return null;
});
const backups = createBackupCoverage({ skips });

// Alerts need a writable DATA_DIR. Without one the rest of the app still works.
let alerts: Alerts | null = null;
let alertsUnavailable = "";
try {
  const store = await AlertStore.open(resolve(config.dataDir), generateVAPIDKeys, config.sessionKey);
  // Channels are extra: a channels.json that cannot be read leaves push working.
  const notifier = await Notifier.open({ dir: resolve(config.dataDir) }).catch((e: Error) => {
    console.warn(`Notification channels are off: ${(e as NodeJS.ErrnoException).code ?? e.name}`);
    return undefined;
  });
  // `restoreTests` comes below: the first check runs only after `start`.
  alerts = createAlerts({ hosts: hosts.list, store, vapidSubject: config.vapidSubject, forecasts, notifier, backups, copies: (id) => restoreTests.copies(id) });
} catch (e) {
  alertsUnavailable = "Alerts are off: the server cannot use its DATA_DIR (see the server log)";
  console.warn(`Alerts are off: cannot use DATA_DIR ${resolve(config.dataDir)}: ${(e as Error).message}`);
}

// "Test this backup" restores a temporary guest, so it needs DATA_DIR to remember it by.
const testStore = await FileTestStore.open(resolve(config.dataDir)).catch((e: Error) => {
  console.warn(`Backup tests are off: cannot use DATA_DIR ${resolve(config.dataDir)}: ${e.message}`);
  return { unavailable: "Backup tests are off: the server cannot use its DATA_DIR (see the server log)" };
});
const restoreTests = createRestoreTests({ hosts, readOnly: config.readOnly, store: testStore, activity, notify: alerts?.notify });
restoreTests.resume();
alerts?.start();

// Temperature history: sampled once a minute from each host with SSH. Without a writable
// DATA_DIR it is kept in memory only.
const temps = await createTempHistory({
  dir: resolve(config.dataDir),
  hosts: hosts.list.map((h) => ({ id: h.id, hasSensors: h.config.sshTarget !== null, sensors: h.sensors })),
});
temps.start();

// Passkeys and TOTP. A damaged auth.json stops the server: starting without it would quietly
// turn a second factor off. Delete the file to reset them (see docs/install.md).
let auth: AuthStore;
try {
  auth = await AuthStore.open(resolve(config.dataDir));
} catch (e) {
  console.error(`Cannot load passkeys and two-factor settings: ${(e as Error).message}`);
  process.exit(1);
}
// Agent tokens. A damaged agents.json stops the server too: starting without it would forget
// which tokens were revoked. Delete the file to remove every token.
let agentStore: AgentStore;
try {
  agentStore = await AgentStore.open(resolve(config.dataDir));
} catch (e) {
  console.error(`Cannot load agent tokens: ${(e as Error).message}`);
  process.exit(1);
}
if (config.require2fa && !auth.data.passkeys.length && !auth.data.totp)
  console.warn("AUTH_REQUIRE_2FA is set, but no passkey or TOTP is set up yet: the password alone still signs in.");

const app = createApp({
  config,
  hosts,
  alerts: alerts ?? { unavailable: alertsUnavailable },
  auth,
  agentStore,
  activity,
  forecasts,
  backups,
  restoreTests,
  temps,
  lock,
  sessions,
  vnc: consoles.vnc,
  distDir: config.staticDir ? resolve(config.staticDir) : resolve(import.meta.dirname, "../../dist"),
});

app.agents.start();
app.warm();

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`PocketPVE on http://${info.address}:${info.port}${config.readOnly ? " (read-only)" : ""}`);
  for (const h of hosts.list) {
    const mode = [
      h.config.protectedVmids.length && `protected: ${h.config.protectedVmids.join(",")}`,
      `node shell: ${h.nodeShell}`,
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`  ${h.id} -> ${h.config.pveUrl.origin} (${mode})`);
  }
  const o = config.oidc;
  if (o) {
    const rules = [o.allowedSubjects.length && `${o.allowedSubjects.length} subject(s)`, o.allowedEmails.length && `${o.allowedEmails.length} e-mail(s)`, o.allowedGroups.length && `groups ${o.allowedGroups.join(",")}`].filter(Boolean).join(", ");
    console.log(`  OIDC sign-in: ${o.issuer.href} (allowed: ${rules})${config.oidcOnly ? ", password sign-in off (OIDC_ONLY)" : ""}`);
  }
}) as Server;
server.on("upgrade", consoles.handleUpgrade);
server.on("error", (e) => {
  console.error(`Cannot listen on ${config.host}:${config.port}: ${e.message}`);
  process.exit(1);
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  consoles.closeAll();
  alerts?.stop();
  temps.stop();
  restoreTests.stop();
  // Also wakes every approval long poll (`?wait=60`), which would otherwise hold server.close().
  app.agents.stop();
  // The stores are written now, not only once every connection has closed: the force-exit
  // timer below must never skip them.
  const flushStores = () => Promise.allSettled([activity?.flush(), agentStore.flush(), temps.flush(), auth.flush(), sessions.flush()]);
  const firstFlush = flushStores();
  // Deliveries already started get the grace period too (retries can take longer: not awaited by the timer).
  const channelsIdle = alerts?.channels?.idle() ?? Promise.resolve();
  server.close(() =>
    // Again after the last request: one still draining may have written since.
    void Promise.allSettled([firstFlush, channelsIdle, ...hosts.list.map((h) => h.pve.close())])
      .then(flushStores)
      .finally(() => process.exit(0)),
  );
  server.closeIdleConnections();
  // Long polls woken above answer after the first sweep and leave their keep-alive sockets idle.
  setInterval(() => server.closeIdleConnections(), 250).unref();
  // Forced exit: the stores are flushed once more (what draining requests wrote), for at most 1 s.
  setTimeout(() => {
    const cap = new Promise((r) => setTimeout(r, 1000).unref());
    void Promise.race([firstFlush.then(flushStores), cap]).finally(() => process.exit(0));
  }, 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
