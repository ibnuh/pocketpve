/**
 * The outage ping: sent after each completed check, never overlapping, under the channels'
 * egress rules, and its URL never leaves the server. Requests go to a small local server
 * through an injected transport (the real one refuses loopback).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLog } from "../activity/log.ts";
import { DEFAULT_APPROVAL } from "../agents/policy.ts";
import { AgentStore } from "../agents/tokens.ts";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { PveError, type Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { signSession } from "../session.ts";
import { CHANNELS_FILE, Notifier } from "./channels/notifier.ts";
import { guardedFetch } from "./channels/egress.ts";
import type { Fetch } from "./channels/send.ts";
import { createAlerts } from "./service.ts";
import { AlertStore } from "./store.ts";

const TOKEN = "S3CRET-ping-uuid-7f";
const URL_WITH_TOKEN = `https://hc.example.com/ping/${TOKEN}?k=${TOKEN}`;

const env = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};

let reachable = true;
const pve: Pve = {
  request: async (_m, path) => {
    if (!reachable) throw new PveError(502, "down");
    if (path === "cluster/resources" || path === "cluster/tasks") return { status: 200, data: [] };
    throw new PveError(404, "nope");
  },
  websocket: () => {
    throw new Error("unused");
  },
  localNode: async () => "pve",
  close: async () => {},
};

let dir: string;
let server: Server;
let status = 200;
let hits: { method: string; url: string }[] = [];
const viaLocal: Fetch = (url, init) => {
  const u = new URL(url);
  return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${u.pathname}${u.search}`, init);
};

beforeEach(async () => {
  reachable = true;
  status = 200;
  hits = [];
  dir = await mkdtemp(join(tmpdir(), "pp-ping-"));
  server = createServer((req, res) => {
    hits.push({ method: req.method!, url: req.url! });
    res.writeHead(status, status === 302 ? { location: "/elsewhere" } : {}).end("OK");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

async function setup(fetchFn: Fetch = viaLocal) {
  const config = loadConfig(env);
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(1), invalidate: () => {} } })));
  const store = await AlertStore.open(dir, () => ({ publicKey: "pub", privateKey: "priv" }));
  const logged: string[] = [];
  const notifier = await Notifier.open({ dir, send: { fetch: fetchFn }, warn: (m) => logged.push(m), log: (m) => logged.push(m) });
  const alerts = createAlerts({ hosts: hosts.list, store, vapidSubject: config.vapidSubject, sharedMaxAgeMs: 0, notifier });
  const activity = await ActivityLog.open(dir);
  const agentStore = AgentStore.memory();
  const app = createApp({ config, hosts, vnc: async () => ({ id: "x", password: "y" }), distDir: "/nonexistent", alerts, activity, agentStore });
  const answers: string[] = [];
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie: `pp_session=${signSession(config.sessionKey)}`, "x-requested-with": "pocketpve" }) => {
    const res = await app.request(
      path,
      { method, headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
    const text = await res.text();
    answers.push(text);
    return { status: res.status, json: () => JSON.parse(text) as Record<string, any> };
  };
  const check = async () => {
    await alerts.check();
    await notifier.idle();
  };
  const on = () => call("PUT", "/api/alerts/ping", { url: URL_WITH_TOKEN, enabled: true });
  return { alerts, notifier, activity, agentStore, call, check, on, answers, logged };
}

describe("outage ping", () => {
  it("is a GET after each completed check, with no rules or channels, also when Proxmox is down", async () => {
    const t = await setup();
    await t.check();
    expect(hits).toEqual([]);
    expect((await t.on()).status).toBe(200);
    await t.call("PUT", "/api/alerts/settings", Object.fromEntries(["guestStopped", "taskFailed", "storage", "smart", "temperature", "rebootRequired", "unreachable"].map((r) => [r, { enabled: false }])));
    await t.check();
    reachable = false;
    await t.check();
    expect(hits).toEqual([
      { method: "GET", url: `/ping/${TOKEN}?k=${TOKEN}` },
      { method: "GET", url: `/ping/${TOKEN}?k=${TOKEN}` },
    ]);
    expect(t.notifier.data.ping.last).toEqual({ at: expect.any(Number), ok: true });
  });

  it("is not sent when a check fails inside", async () => {
    const t = await setup();
    await t.on();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const config = loadConfig(env);
    const broken = createAlerts({
      hosts: [{ id: "x", name: "x", pve, sensors: () => Promise.reject(new Error("bug")), rebootRequired: { read: async () => unavailable(1) } }],
      store: await AlertStore.open(dir, () => ({ publicKey: "pub", privateKey: "priv" })),
      vapidSubject: config.vapidSubject,
      notifier: t.notifier,
    });
    await broken.check();
    await t.notifier.idle();
    expect(hits).toEqual([]);
  });

  it("never overlaps", async () => {
    let calls = 0;
    let release!: () => void;
    const t = await setup(async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return new Response(null);
    });
    await t.on();
    await t.alerts.check();
    await t.alerts.check();
    expect(calls).toBe(1);
    release();
    await t.notifier.idle();
  });

  it("logs once when it starts failing and once on recovery, follows no redirect, and notifies nobody", async () => {
    const t = await setup();
    await t.on();
    status = 302;
    await t.check();
    status = 500;
    await t.check();
    expect(t.notifier.data.ping.last).toMatchObject({ ok: false, detail: "HTTP 500" });
    status = 200;
    await t.check();
    await t.check();
    expect(t.logged).toEqual(["alerts: outage ping failing: HTTP 302 (redirect not followed)", "alerts: outage ping: working again"]);
    expect(hits).toHaveLength(4);
  });

  it("goes through the channels' egress rules", async () => {
    const t = await setup(guardedFetch);
    for (const url of ["http://192.0.2.1/x", "ftp://example.com/x"]) expect((await t.call("PUT", "/api/alerts/ping", { url })).status).toBe(400);
    for (const url of ["https://127.0.0.1/x", "https://169.254.169.254/x", "https://localhost/x"]) {
      expect((await t.call("PUT", "/api/alerts/ping", { url })).status).toBe(200);
      expect(await t.notifier.testPing()).toEqual({ ok: false, detail: "blocked address" });
    }
    await t.call("PUT", "/api/alerts/ping", { url: "http://8.8.8.8/x", lan: true });
    expect(await t.notifier.testPing()).toEqual({ ok: false, detail: "blocked address" });
  });

  it("keeps the URL on the server: not in answers, the activity log, the server log or errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setup(async (url) => {
      throw Object.assign(new TypeError(`fetch failed for ${url}`), { cause: { code: "ECONNRESET", message: url } });
    });
    expect((await t.call("POST", "/api/alerts/ping/test")).status).toBe(409);
    const saved = (await t.on()).json();
    expect(saved.ping).toEqual({ enabled: true, lan: false, urlSet: true, target: "https://hc.example.com", last: null });
    const test = await t.call("POST", "/api/alerts/ping/test");
    expect(test.status).toBe(502);
    expect(test.json().message).toBe("failed: network error (ECONNRESET)");
    expect((await t.call("PUT", "/api/alerts/ping", { url: `http://${TOKEN}.example.com` })).status).toBe(400);
    await t.check();
    await t.call("GET", "/api/alerts/channels");
    await t.activity.flush();
    const events = (await t.call("GET", "/api/activity?limit=50")).json().events as { summary: string }[];
    expect(events.map((e) => e.summary)).toEqual(expect.arrayContaining(["Changed the outage ping (enabled, url)", "Could not send a test outage ping"]));
    const everything = [t.answers.join("\n"), t.logged.join("\n"), JSON.stringify(warn.mock.calls), await readFile(join(dir, "activity.jsonl"), "utf8"), await readFile(join(dir, "alerts.json"), "utf8")];
    expect(everything.filter((s) => s.includes(TOKEN))).toEqual([]);
    expect(await readFile(join(dir, CHANNELS_FILE), "utf8")).toContain(TOKEN);

    // Removing it forgets it.
    const gone = await t.call("PUT", "/api/alerts/ping", { url: null, enabled: false });
    expect(gone.json().ping).toMatchObject({ enabled: false, urlSet: false, target: null });
    expect(await readFile(join(dir, CHANNELS_FILE), "utf8")).not.toContain(TOKEN);
  });

  it("is kept across a restart", async () => {
    const t = await setup();
    await t.on();
    await t.check();
    const again = await Notifier.open({ dir });
    expect(again.data.ping).toMatchObject({ enabled: true, secrets: { url: URL_WITH_TOKEN }, last: { ok: true } });
  });

  it("is out of reach of agent tokens, as are quiet hours", async () => {
    const t = await setup();
    const made = await t.agentStore.create({ name: "bot", scope: "admin", hosts: null, guests: null, ratePerMin: 600, approval: { ...DEFAULT_APPROVAL }, approvalTimeoutMin: 15, expiresAt: null });
    if ("error" in made) throw new Error(made.error);
    const auth = { authorization: `Bearer ${made.secret}` };
    for (const [method, path, body] of [
      ["GET", "/api/alerts/settings"],
      ["PUT", "/api/alerts/settings", { quietHours: { enabled: true } }],
      ["GET", "/api/alerts/channels"],
      ["PUT", "/api/alerts/ping", { url: URL_WITH_TOKEN, enabled: true }],
      ["POST", "/api/alerts/ping/test"],
      ["POST", "/api/alerts/push/status"],
      ["DELETE", "/api/alerts/push/devices"],
      ["DELETE", "/api/alerts/push/devices/abc"],
    ] as const)
      expect((await t.call(method, path, body, auth)).status, `${method} ${path}`).toBe(403);
    expect((await t.call("GET", "/api/alerts", undefined, auth)).status).toBe(200);
  });
});
