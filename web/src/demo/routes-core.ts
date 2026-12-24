/** App routes of the demo (everything under /api that is not the Proxmox passthrough):
 *  session, all-hosts overview, alerts, activity, forecast, host extras, Wake-on-LAN. */
import type { AlertSettings } from "../lib/alerts.ts";
import type { Channels } from "../lib/channels.ts";
import type { AuthedMe, HostInfo, Me, RebootStatus, Sensors, TempHistory, TempSeries } from "../lib/pve-types.ts";
import { activityPage, record } from "./activity.ts";
import { alertAction, alertList, hostAlerts, hostReachable } from "./alerting.ts";
import type { AlertAction } from "./alerting.ts";
import { forecast, guestNow, nodeNow, storageUsed } from "./metrics.ts";
import type { DemoHost, DemoState } from "./model.ts";
import { HttpError, Reply } from "./router.ts";
import type { Ctx, Router } from "./router.ts";
import { demoAddresses } from "./routes-cluster.ts";
import type { DemoServer } from "./server.ts";

const NOT_IN_DEMO = "Not available in the demo: there is no server behind it.";
/** Seconds a woken host takes to answer again. */
export const WAKE_MS = 20_000;

export function hostInfo(h: DemoHost): HostInfo {
  return {
    id: h.id,
    name: h.name,
    pve: { url: h.url, tokenId: "root@pam!pocketpve" },
    node: h.online ? h.nodes[0]!.node : null,
    protectedVmids: h.protectedVmids,
    features: { sensors: true, nodeShell: "ssh", upgrade: true, ctUpdates: true, wol: h.wol },
  };
}

/** A sleeping host comes up once its wake time has passed. */
export function wakeHosts(server: DemoServer, now: number): boolean {
  let changed = false;
  for (const h of server.state.hosts) {
    if (!h.online && h.wakeAt !== undefined && now - h.wakeAt >= WAKE_MS) {
      h.online = true;
      for (const n of h.nodes) n.bootedAt = h.wakeAt + 8000;
      for (const g of h.guests) if (g.status === "running") g.since = h.wakeAt + 15_000;
      hostReachable(server.state, h, now);
      changed = true;
    }
  }
  return changed;
}

function me(c: Ctx): Me {
  if (c.state.signedOut) return { authenticated: false, login: { password: true, oidc: null } };
  const hosts = c.state.hosts.map(hostInfo);
  const first = hosts[0]!;
  const out: AuthedMe = {
    authenticated: true,
    locked: false,
    pve: first.pve,
    node: first.node,
    protectedVmids: first.protectedVmids,
    readOnly: false,
    features: first.features,
    hosts,
    lock: { minutes: null, locked: false, unlockedUntil: null },
    session: { method: "password" },
  };
  return out;
}

function guestFind(c: Ctx) {
  const addresses = c.q.get("addresses") === "1";
  // No request leaves the page: e2e-demo counts these to see what was asked.
  performance.mark(addresses ? "guest-find:addresses" : "guest-find");
  const unanswered = c.state.hosts.filter((h) => !h.online).map((h) => h.id);
  return {
    ...(unanswered.length ? { unanswered } : {}),
    guests: c.state.hosts
      .filter((h) => h.online)
      .flatMap((h) =>
        h.guests.map((g) => ({
          host: h.id,
          type: g.type,
          vmid: g.vmid,
          name: String((g.type === "qemu" ? g.config.name : g.config.hostname) ?? ""),
          status: g.status,
          node: g.node,
          tags: String(g.config.tags ?? ""),
          template: !!g.config.template,
          ...(addresses && g.status === "running" && !g.config.template ? { addresses: demoAddresses(g) } : {}),
        })),
      ),
  };
}

function overview(c: Ctx) {
  const now = c.now;
  return {
    generatedAt: now,
    hosts: c.state.hosts.map((h) => {
      const alerts = hostAlerts(c.state, h.id, now);
      if (!h.online) return { id: h.id, name: h.name, ok: false as const, error: `connect EHOSTUNREACH ${new URL(h.url).hostname}:8006`, noAnswer: true, wol: h.wol, alerts };
      const n = h.nodes[0]!;
      const nn = nodeNow(h, n, now);
      const guests = h.guests.filter((g) => !g.config.template);
      const online = h.nodes.filter((x) => x.online);
      const cpu = online.reduce((s, x) => s + nodeNow(h, x, now).cpu * x.cpus, 0) / online.reduce((s, x) => s + x.cpus, 0);
      const mem = online.reduce((s, x) => ({ used: s.used + nodeNow(h, x, now).memused, total: s.total + x.memTotal }), { used: 0, total: 0 });
      const storages = h.storages
        .flatMap((st) => (st.shared ? [st.nodes[0]!] : st.nodes).map((node) => ({ storage: st.storage, node, used: storageUsed(h, st, now), total: st.total })))
        .filter((s) => s.used / s.total > 0.85)
        .sort((a, b) => b.used / b.total - a.used / a.total);
      const growing = h.storages
        .map((st) => forecast(h, st, st.nodes[0]!, now))
        .filter((f) => f.trend === "growing" && f.daysTo100 !== null)
        .sort((a, b) => (a.daysTo100 ?? 0) - (b.daysTo100 ?? 0))[0];
      const openStopped = new Set(c.state.alerts.filter((a) => a.host === h.id && a.rule === "guestStopped" && a.resolvedAt === null).map((a) => a.id));
      return {
        id: h.id,
        name: h.name,
        ok: true as const,
        node: n.node,
        cpu,
        mem,
        rootfs: { used: nn.rootUsed, total: n.rootTotal },
        uptime: nn.uptime,
        guests: { running: guests.filter((g) => g.status === "running").length, total: guests.length },
        nodes: { online: online.length, total: h.nodes.length },
        guestList: guests.map((g) => {
          const u = guestNow(g, now);
          const name = String(g.config.name ?? g.config.hostname ?? "");
          return { type: g.type, vmid: g.vmid, ...(name ? { name } : {}), status: g.status, cpu: u.cpu, mem: u.mem, maxmem: u.maxmem };
        }),
        alerts,
        rebootRequired: h.rebootRequired,
        storages,
        stoppedOnboot: guests
          .filter((g) => g.status === "stopped" && g.config.onboot && !openStopped.has(`${h.id}:guestStopped:${g.type}/${g.vmid}`))
          .map((g) => ({ type: g.type, vmid: g.vmid, name: String(g.config.name ?? g.config.hostname ?? "") })),
        soonestFull: growing ? { storage: growing.storage, node: growing.node, daysTo100: growing.daysTo100!, full100At: growing.full100At, bytesPerDay: growing.bytesPerDay } : null,
      };
    }),
  };
}

function sensors(h: DemoHost, now: number): Sensors {
  const n = h.nodes[0]!;
  const load = nodeNow(h, n, now).cpu;
  const t = (base: number, k: number) => Math.round((base + k * load + 1.5 * Math.sin(now / 47_000 + base)) * 10) / 10;
  return {
    available: true,
    readings: [
      { chip: "k10temp-pci-00c3", label: "Tctl", temp: t(46, 30), crit: 95 },
      { chip: "nvme-pci-0100", label: "Composite", temp: t(38, 8), high: 81.8, crit: 84.8 },
      { chip: "nvme-pci-0100", label: "Sensor 2", temp: t(41, 10), high: 81.8, crit: 84.8 },
      ...(h.id === "lab" ? [{ chip: "nvme-pci-0400", label: "Composite", temp: t(72, 10), high: 76.8, crit: 84.8 }] : []),
      { chip: "amdgpu-pci-0500", label: "edge", temp: t(39, 6) },
    ],
  };
}

const TEMP_TF: Record<string, { step: number; span: number }> = {
  hour: { step: 60, span: 3600 },
  day: { step: 60, span: 86400 },
  week: { step: 1800, span: 7 * 86400 },
  month: { step: 7200, span: 31 * 86400 },
  year: { step: 86400, span: 366 * 86400 },
};

const tempCache = new Map<string, TempHistory>();

/** The history changes once per bucket: build it once per host, timeframe and bucket (the
 *  day view is 1,440 rows and would otherwise hold up every other request). */
function tempHistory(h: DemoHost, tf: string, now: number): TempHistory {
  const step = (TEMP_TF[tf] ?? TEMP_TF.hour!).step;
  const key = `${h.id}:${tf}:${Math.floor(now / 1000 / step)}`;
  let v = tempCache.get(key);
  if (!v) {
    if (tempCache.size > 20) tempCache.clear();
    v = buildTempHistory(h, tf, now);
    tempCache.set(key, v);
  }
  return v;
}

/** The server's history, made up from the same curves as the live readings (a few weeks of it). */
function buildTempHistory(h: DemoHost, tf: string, now: number): TempHistory {
  const { step, span } = TEMP_TF[tf] ?? TEMP_TF.hour!;
  const series: TempSeries[] = [
    { key: "cpu:k10temp-pci-00c3", group: "cpu", label: "CPU", crit: 95 },
    { key: "drive:nvme-pci-0100", group: "drive", label: h.id === "lab" ? "NVMe 1" : "NVMe", high: 81.8, crit: 84.8 },
    ...(h.id === "lab" ? [{ key: "drive:nvme-pci-0400", group: "drive" as const, label: "NVMe 2", high: 76.8, crit: 84.8 }] : []),
    { key: "other:gpu", group: "other", label: "GPU" },
  ];
  const pick = { cpu: "Tctl", drive: "Composite", other: "edge" };
  const nowS = Math.floor(now / 1000);
  const since = nowS - 23 * 86400;
  const rows: TempHistory["rows"] = [];
  for (let t = Math.max(since, Math.floor((nowS - span) / step) * step); t <= nowS; t += step) {
    const r = sensors(h, t * 1000).readings;
    const row: TempHistory["rows"][number] = { time: t };
    series.forEach((s) => {
      const chip = s.key.split(":")[1];
      const v = r.find((x) => (chip === "gpu" ? x.chip.startsWith("amdgpu") : x.chip === chip) && x.label === pick[s.group])?.temp;
      if (v !== undefined) {
        row[s.key] = v;
        row[`${s.key}:max`] = Math.round((v + (step > 60 ? 4 : 0.5)) * 10) / 10;
      }
    });
    rows.push(row);
  }
  return { available: true, step, series, rows, since };
}

function rebootStatus(h: DemoHost, now: number): RebootStatus {
  return {
    available: true,
    required: h.rebootRequired,
    source: "ssh",
    flag: h.rebootRequired,
    packages: h.rebootRequired ? ["proxmox-kernel-6.17.4-1-pve-signed"] : [],
    runningKernel: "6.17.2-1-pve",
    newestKernel: h.rebootRequired ? "6.17.4-1-pve" : "6.17.2-1-pve",
    kernelPending: h.rebootRequired,
    checkedAt: now - 30_000,
  };
}

/** A world saved before quiet hours existed gets the default. */
function alertSettingsOf(state: DemoState): AlertSettings {
  state.alertSettings.quietHours ??= { enabled: false, start: "22:00", end: "07:00" };
  return state.alertSettings;
}

function channelsView(state: DemoState, now: number): Channels {
  const p = state.ping;
  // An enabled ping has "just been sent": nothing really leaves the browser.
  const last = p?.enabled ? { at: now - 20_000, ok: true } : (p?.last ?? null);
  return {
    appUrl: "",
    channels: [],
    summary: { enabled: false, time: "08:00", channels: [], lastDate: null, last: null },
    ping: { enabled: p?.enabled ?? false, lan: p?.lan ?? false, urlSet: !!p?.target, target: p?.target ?? null, last },
  };
}

/** Only the host of the URL is kept: the rest may hold a real token someone pasted. */
function updatePing(state: DemoState, body: Record<string, unknown>): void {
  const next = { enabled: false, lan: false, target: null as string | null, last: null as Channels["ping"]["last"], ...state.ping };
  if (typeof body.lan === "boolean") next.lan = body.lan;
  if (typeof body.enabled === "boolean") next.enabled = body.enabled;
  if (body.url !== undefined) {
    next.last = null;
    next.target = null;
    if (typeof body.url === "string" && body.url.trim()) {
      const url = URL.parse(body.url.trim());
      if (!url || !/^https?:$/.test(url.protocol)) throw new HttpError(400, "Invalid ping settings", { url: "URL must be a full http:// or https:// address" });
      if (url.protocol === "http:" && !next.lan) throw new HttpError(400, "Invalid ping settings", { url: 'http:// only for a server on your LAN (turn on "On my LAN"); otherwise use https://' });
      next.target = url.origin;
    }
  }
  if (next.enabled && !next.target) throw new HttpError(400, "Invalid ping settings", { url: "is needed to turn the ping on" });
  state.ping = next;
}

function mergeSettings(cur: AlertSettings, patch: Record<string, unknown>): AlertSettings {
  const next = structuredClone(cur) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in next)) continue;
    if (k === "muted" || typeof v !== "object" || v === null) next[k] = v;
    else next[k] = { ...(next[k] as object), ...(v as object) };
  }
  const s = next as unknown as AlertSettings;
  const errors: Record<string, string> = {};
  if (s.storage.warnPct < 50 || s.storage.warnPct > 99) errors["storage.warnPct"] = "between 50 and 99";
  if (s.storage.critPct <= s.storage.warnPct || s.storage.critPct > 100) errors["storage.critPct"] = "above warnPct, at most 100";
  if (s.storageForecast.critDays >= s.storageForecast.warnDays) errors["storageForecast.critDays"] = "fewer than warnDays";
  if (s.quietHours.start === s.quietHours.end) errors["quietHours.end"] = "must differ from the start";
  if (Object.keys(errors).length) throw new HttpError(400, "Invalid alert settings", errors);
  return s;
}

const notInDemo = () => {
  throw new HttpError(501, NOT_IN_DEMO);
};

export function registerCore(r: Router): void {
  r.get("auth/me", me);
  r.post("auth/login", (c) => {
    c.state.signedOut = false;
    record(c.server, { kind: "auth", action: "signin", ok: true, fields: { method: "password" }, summary: "Signed in with the password (demo)" });
    return { ok: true };
  });
  r.post("auth/logout", (c) => {
    c.state.signedOut = true;
    record(c.server, { kind: "auth", action: "signout", ok: true, summary: "Signed out" });
    return { ok: true };
  });
  for (const p of ["auth/passkey/options", "auth/passkey/login", "lock/lock", "lock/unlock", "lock/passkey/options", "lock/settings", "host/sensors/install"]) r.post(p, notInDemo);
  r.get("security", () => ({
    rpId: null,
    method: "password",
    user: null,
    require2fa: false,
    passwordLogin: "password",
    passkeys: [],
    totp: { enabled: false, enabledAt: null, recoveryCodesLeft: 0 },
    oidc: null,
  }));
  r.post("security/sign-out-others", (c) => {
    record(c.server, { kind: "auth", action: "signout.others", ok: true, summary: "Signed out all other devices" });
    return { ok: true };
  });
  r.post("security/*rest", notInDemo);

  r.get("overview", overview);
  r.get("guests/find", guestFind);

  // --- alerts -------------------------------------------------------------------------------
  r.get("alerts", (c) => alertList(c.state, c.now));
  for (const a of ["ack", "unack", "snooze", "unsnooze", "dismiss", "mute"] as AlertAction[]) {
    r.post(`alerts/${a}`, (c) => {
      const before = c.state.alerts.find((x) => x.id === c.body.id);
      const res = alertAction(c.state, a, c.body, c.now);
      const verb = { ack: "Acknowledged", unack: "Took back the acknowledgement of", snooze: `Snoozed (${String(c.body.duration)})`, unsnooze: "Woke", dismiss: "Dismissed", mute: "Muted" }[a];
      record(c.server, {
        kind: "alert",
        action: `alert.${a}`,
        ok: true,
        ...(before ? { host: before.host, hostName: before.hostName, fields: { title: before.title } } : {}),
        summary: `${verb} “${before?.title ?? String(c.body.id)}”${before ? ` on ${before.hostName}` : ""}`,
      });
      return res;
    });
  }
  r.get("alerts/settings", (c) => alertSettingsOf(c.state));
  r.put("alerts/settings", (c) => {
    c.state.alertSettings = mergeSettings(alertSettingsOf(c.state), c.body);
    record(c.server, { kind: "settings", action: "alerts.settings", ok: true, fields: { keys: Object.keys(c.body).join(", ") }, summary: `Changed alert settings (${Object.keys(c.body).join(", ")})` });
    return c.state.alertSettings;
  });
  r.get("alerts/push/key", notInDemo);
  r.post("alerts/push/status", () => ({ subscribed: false, devices: 0, list: [] }));
  r.del("alerts/push/devices", () => ({ removed: 0 }));
  r.del("alerts/push/devices/:id", notInDemo);
  r.post("alerts/push/subscription", notInDemo);
  r.del("alerts/push/subscription", () => ({ removed: false }));
  r.post("alerts/test", notInDemo);

  // --- activity -----------------------------------------------------------------------------
  r.get("activity", (c) => activityPage(c.server, c.q));
  r.get("activity/export", (c) => {
    const lines = [...c.state.activity].reverse().map(({ summary: _s, ...e }) => JSON.stringify(e));
    return new Reply(undefined, 200, { "Content-Type": "application/x-ndjson", "Content-Disposition": 'attachment; filename="pocketpve-demo-activity.jsonl"' }, lines.join("\n") + "\n");
  });

  // --- forecast, host extras ---------------------------------------------------------------
  r.get("forecast/storage", (c) => {
    if (!c.host.online) throw new HttpError(502, `Cannot reach ${c.host.name}`);
    return {
      storages: c.host.storages.flatMap((st) => (st.shared ? [st.nodes[0]!] : st.nodes).map((node) => forecast(c.host, st, node, c.now))),
    };
  });
  r.get("host/sensors", (c) => (c.host.online ? sensors(c.host, c.now) : { available: false, readings: [], reason: "unreachable" }));
  r.get("host/sensors/history", (c) => tempHistory(c.host, c.q.get("timeframe") ?? "hour", c.now));
  r.get("host/reboot-required", (c) => rebootStatus(c.host, c.now));

  // --- Wake-on-LAN ---------------------------------------------------------------------------
  r.post("hosts/:id/wake", (c) => {
    const h = c.state.hosts.find((x) => x.id === c.p.id);
    if (!h) throw new HttpError(404, "Unknown host");
    if (!h.wol) throw new HttpError(400, "This host has no Wake-on-LAN configured");
    if (!h.online && h.wakeAt === undefined) h.wakeAt = c.now;
    record(c.server, { kind: "power", action: "host.wake", ok: true, host: h.id, hostName: h.name, fields: { method: "local" }, summary: `Sent a Wake-on-LAN packet to ${h.name}` });
    return { sent: true, method: "local", tool: "etherwake" };
  });
  r.get("hosts/:id/status", (c) => {
    const h = c.state.hosts.find((x) => x.id === c.p.id);
    if (!h) throw new HttpError(404, "Unknown host");
    return { online: h.online };
  });

  r.post("console/vnc", notInDemo);

  // --- notification channels: they send from a real server ---------------------------------
  r.get("alerts/channels", (c) => channelsView(c.state, c.now));
  r.put("alerts/ping", (c) => {
    updatePing(c.state, c.body);
    record(c.server, { kind: "settings", action: "settings.ping", ok: true, summary: "Changed the outage ping" });
    return channelsView(c.state, c.now);
  });
  r.post("alerts/ping/test", (c) => {
    if (!c.state.ping?.target) throw new HttpError(409, "Set the URL first");
    c.state.ping.last = { at: c.now, ok: true, test: true };
    record(c.server, { kind: "settings", action: "ping.test", ok: true, summary: "Sent a test outage ping" });
    return { ok: true, view: channelsView(c.state, c.now) };
  });
  const noChannels = () => {
    throw new HttpError(501, "Notification channels send messages from a real server: not available in the demo");
  };
  r.put("alerts/channels", noChannels);
  r.put("alerts/channels/:kind", noChannels);
  r.del("alerts/channels/:kind", noChannels);
  r.post("alerts/channels/:kind/test", noChannels);
  r.post("alerts/summary/test", noChannels);
}
