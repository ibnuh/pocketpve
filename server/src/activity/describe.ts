/**
 * Turning requests into activity events, and events into one line of plain text.
 * Pure functions: the unit tests drive them directly.
 */
import { destroyedDisks, words } from "../diskguard.ts";
import { parseVmid, truthy } from "../pvepath.ts";
import { capValue, changedKeys, PVE_ACTION_FIELDS, pickFields } from "./redact.ts";
import type { ActivityEvent, ActivityGuest, ActivityKind, FieldValue } from "./types.ts";

export interface PveDescription {
  kind: ActivityKind;
  action: string;
  node?: string;
  guest?: ActivityGuest;
  fields?: Record<string, FieldValue>;
}

const POWER = new Set(["start", "stop", "shutdown", "reboot", "suspend", "resume", "reset"]);
const NET_KEY = /^(net|ipconfig)\d+$/;
/** The config keys a guest config write sets, removes or reverts. */
const touchedKeys = (params: Record<string, string>) => [...Object.keys(params), ...`${params.delete ?? ""},${params.revert ?? ""}`.split(/[,;\s]+/)];
const isGuestType = (s: string | undefined): s is "qemu" | "lxc" => s === "qemu" || s === "lxc";

/** Adds fields taken from the path (snapshot, volume, service names), capped like any value. */
function withFields(d: PveDescription, extra: Record<string, FieldValue | undefined>): PveDescription {
  const fields: Record<string, FieldValue> = { ...d.fields };
  for (const [k, v] of Object.entries(extra)) {
    const capped = capValue(v);
    if (capped !== undefined) fields[k] = capped;
  }
  return Object.keys(fields).length ? { ...d, fields } : d;
}

/**
 * What a Proxmox write was. `segments` is the decoded API path (`nodes/pve/lxc/112/status/stop`),
 * `params` the merged body and query parameters; only allow-listed keys are kept.
 */
export function describePve(method: string, segments: readonly string[], params: Record<string, string>): PveDescription {
  const d = classify(method, segments, params);
  const picked = pickFields(params, PVE_ACTION_FIELDS[d.action] ?? []);
  if (!picked) return d;
  // What the path said wins over the parameters.
  return { ...d, fields: { ...picked, ...d.fields } };
}

function classify(method: string, segments: readonly string[], params: Record<string, string>): PveDescription {
  const m = method.toUpperCase();
  const s = segments.map((x) => x.toLowerCase());
  const base = (kind: ActivityKind, action: string, extra: Partial<PveDescription> = {}): PveDescription => ({
    kind,
    action,
    ...extra,
  });

  const other = m === "DELETE" ? "pve.delete" : "pve.write";

  if (s[0] === "nodes" && segments[1]) {
    const node = segments[1];
    const type = s[2];
    // nodes/<node>/<qemu|lxc>/<vmid>/...
    const vmid = isGuestType(type) ? parseVmid(segments[3]) : null;
    if (isGuestType(type) && vmid !== null) {
      const guest: ActivityGuest = { type, vmid };
      const rest = s.slice(4);
      const at = { node, guest };
      if (rest[0] === "status" && rest[1] && POWER.has(rest[1])) return base("power", `guest.${rest[1]}`, at);
      if (rest[0] === "snapshot") {
        const name = segments[5];
        const snap = name ? { snapname: name } : {};
        if (!name && m === "POST") return base("backup", "snapshot.create", at);
        if (name && rest[2] === "rollback") return withFields(base("backup", "snapshot.rollback", at), snap);
        if (name && m === "DELETE") return withFields(base("backup", "snapshot.delete", at), snap);
        return withFields(base("backup", "snapshot.edit", at), snap);
      }
      if (rest.length === 0 && m === "DELETE") return base("config", "guest.delete", at);
      if (rest[0] === "config" || rest[0] === "pending" || rest[0] === "unlink") {
        // Deleting an unusedN entry, any disk with `force`, or `unlink` destroys the volume. What
        // else the same request changes is named too.
        const gone = destroyedDisks(m, segments, params);
        if (gone.length) {
          const detached = words(params.delete).filter((k) => !gone.includes(k));
          const also = changedKeys({ ...params, delete: detached.join(",") }, ["force", "idlist"]);
          return withFields(base("config", "guest.delete-disk", at), { keys: gone.join(", "), also });
        }
        const net = touchedKeys(params).some((k) => NET_KEY.test(k));
        return withFields(base("config", net ? "guest.network" : "guest.config", at), { keys: changedKeys(params) });
      }
      if (rest[0] === "resize") return base("config", "guest.resize", at);
      if (rest[0] === "move_disk" || rest[0] === "move_volume") return base("config", "guest.move-disk", at);
      if (rest[0] === "migrate") return base("config", "guest.migrate", at);
      if (rest[0] === "remote_migrate") return base("config", "guest.remote-migrate", at);
      if (rest[0] === "clone") return base("config", "guest.clone", at);
      if (rest[0] === "template") return base("config", "guest.template", at);
      if (rest[0] === "firewall") return base("config", "guest.firewall", at);
      if (rest[0] === "agent") return withFields(base("power", "guest.agent", at), { command: rest[1] });
      return withFields(base("config", "guest.change", at), { api: rest.join("/") || undefined });
    }

    // Create or restore a guest: nodes/<node>/<qemu|lxc>
    if (isGuestType(type) && segments.length === 3 && m === "POST") {
      const id = parseVmid(params.vmid);
      const guest = id !== null ? { guest: { type, vmid: id } as ActivityGuest } : {};
      const restore = type === "qemu" ? params.archive !== undefined : truthy(params.restore);
      return base(restore ? "backup" : "config", restore ? "guest.restore" : "guest.create", { node, ...guest });
    }
    if (s[2] === "vzdump") {
      const id = parseVmid(params.vmid);
      return base("backup", "backup.create", { node, ...(id !== null ? { guest: { type: "qemu", vmid: id } as ActivityGuest } : {}) });
    }
    if (s[2] === "status" && segments.length === 3) {
      const command = typeof params.command === "string" ? params.command.toLowerCase() : "";
      return base("power", command === "reboot" || command === "shutdown" ? `node.${command}` : "node.status", { node });
    }
    if (s[2] === "startall" || s[2] === "stopall" || s[2] === "suspendall" || s[2] === "migrateall") return base("power", `node.${s[2]}`, { node });
    if (s[2] === "wakeonlan") return base("power", "node.wake", { node });
    if (s[2] === "services" && segments[3] && s[4])
      return withFields(base("config", `service.${s[4]}`, { node }), { service: segments[3] });
    if (s[2] === "apt" && s[3] === "update") return base("config", "node.apt-update", { node });
    if (s[2] === "storage" && segments[3]) {
      const storage = { storage: segments[3] };
      if (s[4] === "content" && segments[5] && m === "DELETE") return withFields(base("config", "volume.delete", { node }), { ...storage, volume: segments.slice(5).join("/") });
      if (s[4] === "prunebackups" && m === "DELETE") return withFields(base("backup", "backup.prune", { node }), storage);
      if (s[4] === "download-url") return withFields(base("config", "storage.download", { node }), storage);
      if (s[4] === "oci-registry-pull") return withFields(base("config", "storage.oci-pull", { node }), storage);
      if (s[4] === "upload") return withFields(base("config", "storage.upload", { node }), storage);
      return withFields(base("config", "storage.change", { node }), storage);
    }
    // A container template from the catalogue: nodes/<node>/aplinfo { storage, template }.
    if (s[2] === "aplinfo" && m === "POST") return base("config", "template.download", { node });
    if (s[2] === "network" && segments.length === 3 && m === "PUT") return base("config", "node.network-apply", { node });
    if (s[2] === "network" && segments.length === 3 && m === "DELETE") return base("config", "node.network-revert", { node });
    if (s[2] === "network")
      return withFields(base("config", "node.network", { node }), { iface: segments[3] ?? (typeof params.iface === "string" ? params.iface : undefined) });
    if (s[2] === "firewall") return base("config", "node.firewall", { node });
    if (s[2] === "disks") return base("config", "node.disks", { node });
    if (s[2] === "config" || s[2] === "dns" || s[2] === "hosts" || s[2] === "time")
      return withFields(base("config", "node.config", { node }), { keys: changedKeys(params) });
    return base("config", other, { node });
  }
  if (s[0] === "cluster" && s[1] === "bulk-action") return withFields(base("power", "cluster.bulk"), { command: s[3], vms: params.vms });
  if (s[0] === "cluster" && s[1] === "backup") return base("backup", m === "DELETE" ? "backup.job-delete" : "backup.job");
  if (s[0] === "cluster" && s[1] === "firewall") return base("config", "cluster.firewall");
  if (s[0] === "cluster" && s[1] === "ha") return withFields(base("config", "cluster.ha"), { sid: segments[3] ?? params.sid, state: params.state });
  return base("config", other);
}

/* ---------------------------------------------------------------- summary */

/** [imperative, past tense]: "Could not stop …" / "Stopped …". */
const VERBS: Record<string, [string, string]> = {
  "guest.start": ["start", "Started"],
  "guest.stop": ["stop", "Stopped"],
  "guest.shutdown": ["shut down", "Shut down"],
  "guest.reboot": ["reboot", "Rebooted"],
  "guest.suspend": ["suspend", "Suspended"],
  "guest.resume": ["resume", "Resumed"],
  "guest.reset": ["reset", "Reset"],
  "guest.agent": ["send a guest agent command to", "Sent a guest agent command to"],
  "guest.delete": ["delete", "Deleted"],
  "guest.config": ["change the configuration of", "Changed the configuration of"],
  "guest.network": ["change the network of", "Changed the network of"],
  "guest.resize": ["resize a disk of", "Resized a disk of"],
  "guest.move-disk": ["move a disk of", "Moved a disk of"],
  "guest.delete-disk": ["delete a disk of", "Deleted a disk of"],
  "guest.migrate": ["migrate", "Migrated"],
  "guest.remote-migrate": ["migrate", "Migrated"],
  "guest.clone": ["clone", "Cloned"],
  "guest.template": ["convert to a template", "Converted to a template"],
  "guest.firewall": ["change the firewall of", "Changed the firewall of"],
  "guest.change": ["change", "Changed"],
  "guest.create": ["create", "Created"],
  "guest.restore": ["restore", "Restored"],
  "snapshot.create": ["snapshot", "Took a snapshot of"],
  "snapshot.delete": ["delete a snapshot of", "Deleted a snapshot of"],
  "snapshot.rollback": ["roll back", "Rolled back"],
  "snapshot.edit": ["edit a snapshot of", "Edited a snapshot of"],
  "backup.create": ["back up", "Backed up"],
  "backup.risky": ["back up", "Backed up"],
  "backup.skip": ["turn off backup warnings for", "Turned off backup warnings for"],
  "backup.unskip": ["turn on backup warnings for", "Turned on backup warnings for"],
  "guest.apt-update": ["check for updates in", "Checked for updates in"],
};

const STARTUP_VERB: [string, string] = ["change the startup order of", "Changed the startup order of"];

/** Notification channel names as they read in a sentence. */
const CHANNEL_TEXT: Record<string, string> = { ntfy: "ntfy", telegram: "Telegram", gotify: "Gotify", email: "email", webhook: "webhook" };

/** How a sign-in method reads in a sentence. */
const METHOD_TEXT: Record<string, string> = { "password+2fa": "password and code", oidc: "OIDC" };

const hostPart = (e: ActivityEvent) => (e.hostName || e.host ? ` on ${e.hostName || e.host}` : "");
const quote = (v: FieldValue | undefined) => (v === undefined || v === "" ? "" : ` “${String(v)}”`);

export function guestLabel(g: ActivityGuest): string {
  return `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}${g.name ? ` ${g.name}` : ""}`;
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

function backupTestSummary(e: ActivityEvent): string {
  const of = e.guest ? `a backup of ${guestLabel(e.guest)}` : "a backup";
  const temp = e.fields?.temp !== undefined ? ` ${String(e.fields.temp)}` : "";
  switch (e.action) {
    case "backup-test.start":
      return done(e, ["start a test of", "Started a test of"], of);
    case "backup-test.cancel":
      return done(e, ["cancel a backup test", "Cancelled a backup test"], "");
    case "backup-test.retry":
      return done(e, ["retry a backup test's cleanup", "Retried a backup test's cleanup"], "");
    case "backup-test.forget":
      return done(e, ["dismiss a left-over test guest", "Dismissed a left-over test guest"], "");
    case "backup-test.cleanup":
      return withHost(e, e.ok ? `Removed the temporary guest${temp} of a backup test` : `A backup test left the temporary guest${temp} behind`);
    default: {
      const result = String(e.fields?.result ?? "");
      const words = result === "passed" ? "passed" : result === "cancelled" ? "was cancelled" : result === "unsafe" ? "was not run safely" : "failed";
      return withHost(e, `The test of ${of} ${words}`);
    }
  }
}

/** `text` plus " on <host>", unless the text already names it (a host named like its node). */
function withHost(e: ActivityEvent, text: string): string {
  const host = e.hostName || e.host;
  return (host && !(text.includes(host) && text.split(/\s+/).includes(host)) ? `${text}${hostPart(e)}` : text).trim();
}

function done(e: ActivityEvent, verb: [string, string], object: string, extra = ""): string {
  const text = withHost(e, `${object}${extra}`);
  const v = e.ok ? verb[1] : `Could not ${verb[0]}`;
  return text ? `${v} ${text}` : v;
}

function consoleTarget(e: ActivityEvent): string {
  const term = e.fields?.term;
  if (e.guest) return `${term === "ct-upgrade" ? "the update terminal" : "the console"} of ${guestLabel(e.guest)}`;
  if (term === "upgrade") return `the upgrade terminal on ${e.node ?? "the node"}`;
  return `a shell on ${e.node ?? "the node"}`;
}

/** What agents and approvals read as. */
function agentSummary(e: ActivityEvent): string | null {
  const f = e.fields ?? {};
  const who = `agent${quote(e.agent ?? f.agent)}`;
  const request = typeof f.request === "string" ? f.request : "";
  const what = request ? summariseCore({ ...e, kind: "config", action: request, ok: false }).replace(/^Could not /, "") : "an action";
  switch (e.action) {
    case "agent.create":
      return done(e, ["make agent token", "Made agent token"], "", quote(f.name));
    case "agent.update":
      return done(e, ["change agent token", "Changed agent token"], "", quote(f.name));
    case "agent.revoke":
      return done(e, ["revoke agent token", "Revoked agent token"], "", quote(f.name));
    case "agent.delete":
      return done(e, ["delete agent token", "Deleted agent token"], "", quote(f.name));
    case "agent.refused":
      return `${String(f.count)} more refused ${f.count === 1 ? "request" : "requests"} from ${who}`;
    case "approval.request":
      return `${who[0]!.toUpperCase()}${who.slice(1)} asked to ${what}`;
    case "approval.approve":
      return e.ok ? `Approved: ${what} (${who})` : `Could not approve: ${what} (${who})`;
    case "approval.deny":
      return `Denied: ${what} (${who})`;
    case "approval.expire":
      return `Approval timed out: ${what} (${who})`;
    case "approval.cancel":
      return `Approval cancelled (token revoked): ${what} (${who})`;
    case "approval.failed":
      return `Approved request failed: ${what} (${who})`;
  }
  return null;
}

/** One line for the list, e.g. "Stopped CT 112 media on office"; "… (agent “hermes”)" when a token did it. */
export function summarise(e: ActivityEvent): string {
  if (e.kind === "agent") return agentSummary(e) ?? e.action;
  const text = summariseCore(e);
  return e.agent ? `${text} (agent${quote(e.agent)})` : text;
}

/** What sets a backup apart that an agent may not simply start (agents/policy.ts agentAction). */
const riskyBackup = (f: Record<string, FieldValue>) =>
  ` (${f.mode === "snapshot" ? "" : `mode ${String(f.mode ?? "not given")}, `}may stop it or remove old backups)`;

function summariseCore(e: ActivityEvent): string {
  const f = e.fields ?? {};
  const verb = e.action === "guest.config" && f.keys === "startup" ? STARTUP_VERB : VERBS[e.action];
  if (verb && e.guest) {
    const extra =
      e.action.startsWith("snapshot.") && f.snapname ? quote(f.snapname)
      : (e.action === "guest.config" || e.action === "guest.network") && f.keys && verb !== STARTUP_VERB ? ` (${String(f.keys)})`
      : e.action === "guest.delete-disk" && f.keys ? ` (${String(f.keys)}${f.also ? `; also changes ${String(f.also)}` : ""})`
      : e.action === "guest.restore" && truthy(String(f.force ?? "")) ? ", overwriting what is there"
      : e.action === "backup.risky" ? riskyBackup(f)
      : e.action === "guest.move-disk" && f.storage ? ` (${String(f.disk ?? f.volume ?? "disk")} to ${String(f.storage)}${truthy(String(f.delete ?? "")) ? ", old copy deleted" : ""})`
      : e.action === "guest.migrate" && f.target ? ` to ${String(f.target)}`
      : e.action === "guest.remote-migrate" ? ` to another cluster${truthy(String(f.delete ?? "")) ? ", deleted here" : ""}`
      : "";
    return done(e, verb, guestLabel(e.guest), extra);
  }
  const node = e.node ?? "the node";
  const how = f.method ? ` with ${METHOD_TEXT[String(f.method)] ?? String(f.method)}` : "";
  const as = f.user ? ` as ${String(f.user)}` : "";
  switch (e.action) {
    case "signin":
      return e.ok ? `Signed in${how}${as}` : `Failed sign-in${how}${as}${e.ip ? ` from ${e.ip}` : ""}`;
    case "signin.refused":
      return `${String(f.count)} more refused sign-in ${f.count === 1 ? "attempt" : "attempts"}`;
    case "unlock":
      return e.ok ? `Unlocked the app${how}${as}` : `Failed unlock${how}${as}`;
    case "lock":
      return "Locked the app";
    case "lock.settings":
      return done(e, ["change the app lock", f.minutes ? `Set the app lock to ${String(f.minutes)} min` : "Turned the app lock off"], "");
    case "signout":
      return "Signed out";
    case "signout.others": {
      const removed = f.count ? `, notifications off on ${String(f.count)} ${f.count === 1 ? "device" : "devices"}` : "";
      return done(e, ["sign out other devices", "Signed out all other devices"], "") + removed;
    }
    case "password.code-asked":
      return "Right password, code asked";
    case "password.check":
      return "Password entered in Settings";
    case "passkey.add":
      return done(e, ["add a passkey", "Added a passkey"], "", quote(f.name));
    case "passkey.rename":
      return done(e, ["rename a passkey", "Renamed a passkey"], "", f.name ? ` to${quote(f.name)}` : "");
    case "passkey.delete":
      return done(e, ["remove a passkey", "Removed a passkey"], "", quote(f.name));
    case "totp.enable":
      return done(e, ["turn on two-factor codes", "Turned on two-factor codes"], "");
    case "totp.disable":
      return done(e, ["turn off two-factor codes", "Turned off two-factor codes"], "");
    case "totp.recovery":
      return done(e, ["make new recovery codes", "Made new recovery codes"], "");
    case "alert.ack":
    case "alert.unack":
    case "alert.snooze":
    case "alert.unsnooze":
    case "alert.dismiss":
    case "alert.mute": {
      const verbs: Record<string, [string, string]> = {
        "alert.ack": ["acknowledge", "Acknowledged"],
        "alert.unack": ["un-acknowledge", "Un-acknowledged"],
        "alert.snooze": ["snooze", "Snoozed"],
        "alert.unsnooze": ["unsnooze", "Unsnoozed"],
        "alert.dismiss": ["dismiss", "Dismissed"],
        "alert.mute": ["mute", "Muted"],
      };
      const what = f.alert ? `alert${quote(f.alert)}` : "an alert";
      const extra = e.action === "alert.snooze" && f.duration ? ` for ${String(f.duration)}` : "";
      return done(e, verbs[e.action]!, what, extra);
    }
    case "settings.alerts":
      return done({ ...e, host: undefined, hostName: undefined }, ["change alert settings", "Changed alert settings"], "", f.keys ? ` (${String(f.keys)})` : "");
    case "channel.update":
    case "channel.remove":
    case "channel.test": {
      const name = CHANNEL_TEXT[String(f.channel)] ?? "a notification";
      if (e.action === "channel.test") return done(e, [`send a test to ${name}`, `Sent a test to ${name}`], "");
      if (e.action === "channel.remove") return done(e, [`remove the ${name} channel`, `Removed the ${name} channel`], "");
      return done(e, [`change the ${name} channel`, `Changed the ${name} channel`], "", f.changed ? ` (${String(f.changed)})` : "");
    }
    case "settings.notify":
      return done(e, ["change notification settings", "Changed notification settings"], "", f.changed ? ` (${String(f.changed)})` : "");
    case "settings.ping":
      return done(e, ["change the outage ping", "Changed the outage ping"], "", f.changed ? ` (${String(f.changed)})` : "");
    case "push.subscribe":
      return done(e, ["turn on push notifications", "Turned on push notifications"], "", f.pushDevice ? ` for ${String(f.pushDevice)}` : "");
    case "push.remove":
      return done(e, ["turn off push notifications", "Turned off push notifications"], "", f.pushDevice ? ` for ${String(f.pushDevice)}` : "");
    case "push.remove-all":
      return done(e, ["remove all push devices", "Removed all push devices"], "", f.count ? ` (${String(f.count)})` : "");
    case "ping.test":
      return done(e, ["send a test outage ping", "Sent a test outage ping"], "");
    case "summary.test":
      return done(e, ["send a test daily summary", "Sent a test daily summary"], "");
    case "backup-test.start":
    case "backup-test.cancel":
    case "backup-test.retry":
    case "backup-test.forget":
    case "backup-test.result":
    case "backup-test.cleanup":
      return backupTestSummary(e);
    case "wol.send":
      return e.ok ? `Sent Wake-on-LAN to ${e.hostName || e.host}` : `Could not send Wake-on-LAN to ${e.hostName || e.host}`;
    case "sensors.install":
      return done(e, ["install lm-sensors", "Installed lm-sensors"], "");
    case "console.open":
      return done(e, ["open", "Opened"], consoleTarget(e));
    case "console.close":
      return `Closed ${withHost(e, consoleTarget(e))}${e.durationS !== undefined ? ` after ${formatDuration(e.durationS)}` : ""}`;
    case "node.reboot":
      return done(e, ["reboot", "Rebooted"], `node ${node}`);
    case "node.shutdown":
      return done(e, ["shut down", "Shut down"], `node ${node}`);
    case "node.startall":
      return done(e, ["start all guests on", "Started all guests on"], node);
    case "node.stopall":
      return done(e, ["stop all guests on", "Stopped all guests on"], node);
    case "node.suspendall":
      return done(e, ["suspend all guests on", "Suspended all guests on"], node);
    case "node.migrateall":
      return done(e, ["migrate all guests off", "Migrated all guests off"], node);
    case "node.wake":
      return done(e, ["wake a node from", "Woke a node from"], node);
    case "node.apt-update":
      return done(e, ["refresh the package lists of", "Refreshed the package lists of"], node);
    case "node.network":
      return done(e, ["change the network of", "Changed the network of"], node, f.iface ? ` (${String(f.iface)})` : "");
    case "node.network-apply":
      return done(e, ["apply the pending network changes of", "Applied the pending network changes of"], node);
    case "node.network-revert":
      return done(e, ["revert the pending network changes of", "Reverted the pending network changes of"], node);
    case "node.firewall":
      return done(e, ["change the firewall of", "Changed the firewall of"], node);
    case "node.disks":
      return done(e, ["change the disks of", "Changed the disks of"], node);
    case "node.config":
      return done(e, ["change the settings of", "Changed the settings of"], node, f.keys ? ` (${String(f.keys)})` : "");
    case "volume.delete":
      return done(e, ["delete", "Deleted"], String(f.volume ?? "a volume"));
    case "storage.download":
      return done(e, ["start downloading", "Started downloading"], f.filename ? `“${String(f.filename)}” to` : "a file to", ` ${String(f.storage ?? "storage")}`);
    case "storage.oci-pull":
      return done(e, ["start pulling", "Started pulling"], f.reference ? `“${String(f.reference)}” to` : "an OCI image to", ` ${String(f.storage ?? "storage")}`);
    case "template.download":
      return done(e, ["start downloading a template to", "Started downloading a template to"], String(f.storage ?? "storage"), f.template ? `${quote(f.template)}` : "");
    case "storage.upload":
      return done(e, ["upload to", "Uploaded to"], String(f.storage ?? "storage"));
    case "storage.change":
      return done(e, ["change", "Changed"], `storage ${String(f.storage ?? "")}`.trim());
    case "backup.create":
      return done(e, ["start a backup on", "Started a backup on"], node);
    case "backup.risky":
      return done(e, ["start a backup on", "Started a backup on"], node, `${f.vmid ? ` of ${String(f.vmid)}` : ""}${riskyBackup(f)}`);
    case "backup.prune":
      return done(e, ["remove old backups on", "Removed old backups on"], `storage ${String(f.storage ?? "")}`.trim());
    case "cluster.bulk":
      return done(e, [`${String(f.command ?? "change")} several guests`, `Asked several guests to ${String(f.command ?? "change")}`], "", f.vms ? ` (${String(f.vms)})` : "");
    case "backup.job":
      return done(e, ["change a backup job", "Changed a backup job"], "");
    case "backup.skip":
    case "backup.unskip":
      return done(e, VERBS[e.action]!, f.count ? `${String(f.count)} guests` : "guests");
    case "backup.job-delete":
      return done(e, ["delete a backup job", "Deleted a backup job"], "");
    case "cluster.ha":
      return done(e, ["change the HA settings", "Changed the HA settings"], f.sid ? `of ${String(f.sid)}` : "", f.state ? ` (${String(f.state)})` : "");
    case "cluster.firewall":
      return done(e, ["change the cluster firewall", "Changed the cluster firewall"], "");
  }
  const op = e.action.startsWith("service.") ? SERVICE_VERBS[e.action.slice(8)] : undefined;
  if (op && f.service) return done(e, op, `service ${String(f.service)}`, ` on ${node}`);
  if (verb) return done(e, verb, "a guest");
  if (e.method && e.path) return `${e.method} ${e.path}${e.ok ? "" : " (failed)"}${hostPart(e)}`;
  return e.action;
}

const SERVICE_VERBS: Record<string, [string, string]> = {
  start: ["start", "Started"],
  stop: ["stop", "Stopped"],
  restart: ["restart", "Restarted"],
  reload: ["reload", "Reloaded"],
};

/**
 * Every fixed word a summary can have, in lower case and cut at anything but letters, digits and
 * `._/:@+-`. The search (search.ts) looks for any other word in the stored line itself, so one
 * missing here would hide events; search.test.ts compares the list with the code above.
 * ("undefined" is what a value an event lacks reads as. Names that stand for the same word in the
 * line, as "Telegram" for telegram, are not fixed words.)
 */
export const SUMMARY_WORDS: readonly string[] = `
  : a acknowledge acknowledged action add added after agent alert all also an and another app applied apply
  approval approve: approved approved: as asked attempt attempts back backed backup backups behind cancel
  cancelled change changed changes channel check checked cleanup clone cloned closed cluster code codes command
  config configuration console convert converted copy could create created ct daily delete deleted denied:
  device devices disk disks dismiss dismissed down downloading edit edited entered failed failed: file
  firewall for from given guest guests h ha here image in install installed is it job left left-over
  lists lm-sensors lock locked made make may migrate migrated min mode more move moved mute muted network new
  node not notification notifications oci of off old on open opened or order other out out: outage
  overwriting package passed passkey password pending ping pulling push reboot rebooted recovery refresh
  refreshed refused reload reloaded remove removed rename renamed request requests reset resize resized restart
  restarted restore restored resume resumed retried retry revert reverted revoke revoked right roll rolled run s
  safely send sent service set settings several shell shut sign sign-in signed snapshot snooze snoozed start
  started startup stop stopped storage summary suspend suspended template temporary terminal test the
  there timed to token took turn turned two-factor un-acknowledge un-acknowledged unlock unlocked unsnooze
  undefined unsnoozed up update updates upgrade upload uploaded vm volume wake wake-on-lan warnings was what with
  woke
`.trim().split(/\s+/);
