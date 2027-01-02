import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebPushError } from "web-push";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { PveError, type Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { signSession } from "../session.ts";
import { parseSubscription, pushHostAllowed, type Send } from "./push.ts";
import { type AlertsDeps, BACKUPS_MS, createAlerts, mapResources, RETRY_MS, smartCounters, SMART_MS, withHostParam, type AlertHost } from "./service.ts";
import type { BackupCoverage } from "../backup-service.ts";
import { applySettingsPatch, normalizeSettings } from "./settings.ts";
import { AlertStore, STORE_FILE, writeAtomic } from "./store.ts";
import { DEFAULT_SETTINGS } from "./types.ts";
import { pveStub, TEST_ENV } from "../test-support.ts";

const P256 = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
const AUTH = Buffer.alloc(16, 9).toString("base64url");
const SUB = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: P256, auth: AUTH } };
const keys = () => ({ publicKey: "pub", privateKey: "priv" });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pp-alerts-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("store", () => {
  it("creates the file with mode 600 and keeps the VAPID keys across opens", async () => {
    const a = await AlertStore.open(join(dir, "data"), () => ({ publicKey: "k1", privateKey: "p1" }));
    const st = await stat(a.file);
    expect(st.mode & 0o777).toBe(0o600);
    a.data.settings.storage.warnPct = 80;
    await a.save();
    const b = await AlertStore.open(join(dir, "data"), () => ({ publicKey: "k2", privateKey: "p2" }));
    expect(b.data.vapid.publicKey).toBe("k1");
    expect(b.data.settings.storage.warnPct).toBe(80);
  });

  it("refuses a damaged file instead of replacing it", async () => {
    await writeFile(join(dir, STORE_FILE), "{ not json");
    await expect(AlertStore.open(dir, keys)).rejects.toThrow(/not valid JSON/);
    expect(await readFile(join(dir, STORE_FILE), "utf8")).toBe("{ not json");
  });

  it("removes the temp file when a write or the rename fails", async () => {
    const file = join(dir, "data.json");
    await expect(writeAtomic(file, 1 as unknown as string)).rejects.toThrow(TypeError);
    await mkdir(file);
    await expect(writeAtomic(file, "{}")).rejects.toThrow(/EISDIR|ENOTEMPTY|EEXIST/);
    expect(await readdir(dir)).toEqual(["data.json"]);
  });

  it("serializes concurrent saves and leaves no temp files", async () => {
    const s = await AlertStore.open(dir, keys);
    await Promise.all(Array.from({ length: 20 }, (_, i) => ((s.data.settings.unreachable.checks = i + 1), s.save())));
    const again = JSON.parse(await readFile(s.file, "utf8"));
    expect(again.settings.unreachable.checks).toBe(20);
    expect(await readdir(dir)).toEqual([STORE_FILE]);
  });
});

describe("settings", () => {
  it("validates patches field by field", () => {
    expect(applySettingsPatch(DEFAULT_SETTINGS, { storage: { warnPct: 85 } })).toMatchObject({ settings: { storage: { warnPct: 85, critPct: 95 } } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { storage: { warnPct: 96 } })).toEqual({ errors: { "storage.critPct": "must be above the warning level" } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { smart: { enabled: "yes" }, temperature: { threshold: "hot" } })).toEqual({
      errors: { "smart.enabled": "must be true or false", "temperature.threshold": 'must be "crit" or "high"' },
    });
    expect(normalizeSettings({ storage: { warnPct: "x" }, smart: { enabled: false } })).toMatchObject({ storage: { warnPct: 90 }, smart: { enabled: false } });
  });
});

describe("push subscriptions", () => {
  it("accepts only browser push services and well-formed keys", () => {
    expect(parseSubscription(SUB)).toEqual({ subscription: SUB });
    expect(pushHostAllowed("web.push.apple.com")).toBe(true);
    expect(pushHostAllowed("updates.push.services.mozilla.com")).toBe(true);
    expect(pushHostAllowed("evilpush.apple.com.attacker.net")).toBe(false);
    // `url.parse` would connect to 127.0.0.1 here.
    expect(pushHostAllowed("127.0.0.1;.push.apple.com")).toBe(false);
    expect(parseSubscription({ ...SUB, endpoint: "https://192.168.1.1/x" })).toEqual({ error: "Unknown push service 192.168.1.1" });
    expect(parseSubscription({ ...SUB, endpoint: "http://fcm.googleapis.com/x" })).toHaveProperty("error");
    expect(parseSubscription({ ...SUB, endpoint: "https://fcm.googleapis.com:8443/x" })).toHaveProperty("error");
    expect(parseSubscription({ ...SUB, keys: { p256dh: AUTH, auth: AUTH } })).toEqual({ error: "Invalid p256dh key" });
  });
});

describe("PVE mapping", () => {
  it("maps resources and reads SMART counters from ATA and NVMe", () => {
    const { guests, storages } = mapResources([
      { type: "qemu", vmid: 106, name: "web", node: "pve", status: "running", template: 0 },
      { type: "lxc", vmid: 9000, node: "pve", status: "stopped" },
      { type: "storage", storage: "local", node: "pve", status: "available", disk: 1, maxdisk: 2 },
      { type: "node", node: "pve" },
    ]);
    expect(guests).toEqual([
      { type: "qemu", vmid: 106, name: "web", node: "pve", status: "running", template: false },
      { type: "lxc", vmid: 9000, node: "pve", status: "stopped", template: false },
    ]);
    expect(storages).toEqual([{ node: "pve", storage: "local", status: "available", disk: 1, maxdisk: 2 }]);
    expect(
      smartCounters({
        attributes: [
          { id: "  5", raw: "1272" },
          { id: "197", raw: "0" },
          { id: "198", raw: "3 (0 0)" },
          { id: "  9", raw: "17857h+15m" },
        ],
      }),
    ).toEqual({ reallocated: 1272, pending: 0, uncorrectable: 3 });
    expect(smartCounters({ type: "text", text: "Media and Data Integrity Errors:    1,024\n" })).toEqual({ mediaErrors: 1024 });
  });
});

describe("service and routes", () => {

  const fakePve = (resources: () => unknown, tasks: () => unknown = () => []): Pve => ({
      request: async (_m, path) => {
        if (path === "cluster/resources") return { status: 200, data: resources() };
        if (path === "cluster/tasks") return { status: 200, data: tasks() };
        throw new PveError(404, "nope");
      },
      ...pveStub("pve"),
    });
  const noReboot = { read: async () => unavailable(1), invalidate: () => {} };

  async function setup(resources: () => unknown, extraHosts: AlertHost[] = [], extraEnv: Record<string, string> = {}, clock?: () => number, deps: Partial<AlertsDeps> & { tasks?: () => unknown } = {}) {
    const config = loadConfig({ ...TEST_ENV, ...extraEnv });
    const pve = fakePve(resources, deps.tasks);
    const sent: { endpoint: string; payload: unknown; urgency: string | undefined }[] = [];
    let reject: number | null = null;
    const send: Send = async (sub, payload, opts) => {
      if (reject) throw new WebPushError("gone", reject, {}, "", sub.endpoint);
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), urgency: opts.urgency });
      return { statusCode: 201, body: "", headers: {} };
    };
    const store = await AlertStore.open(dir, keys);
    store.data.settings = { ...DEFAULT_SETTINGS, smart: { enabled: false }, temperature: { enabled: false, threshold: "crit" } };
    const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: noReboot })));
    // Checks run back to back here, with new data each time: no shared answer is reused.
    const alerts = createAlerts({ hosts: [...hosts.list, ...extraHosts], store, vapidSubject: config.vapidSubject, send, sharedMaxAgeMs: 0, ...(clock ? { now: clock } : {}), ...deps });
    const app = createApp({ config, hosts, vnc: async () => ({ id: "x", password: "y" }), distDir: "/nonexistent", alerts });
    const cookie = `pp_session=${signSession(config.sessionKey)}`;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie, "x-requested-with": "pocketpve" }) =>
      app.request(
        path,
        { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) },
        { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
      );
    return { alerts, call, sent, store, setReject: (s: number | null) => (reject = s) };
  }

  it("guards the routes with the session and the CSRF header", async () => {
    const { call } = await setup(() => []);
    expect((await call("GET", "/api/alerts", undefined, {})).status).toBe(401);
    expect((await call("POST", "/api/alerts/test", {}, { cookie: "x" })).status).toBe(403);
  });

  it("subscribes, pushes title/body/url only on a new alert, and drops gone subscriptions", async () => {
    let pct = 50;
    const { alerts, call, sent, setReject, store } = await setup(() => [{ type: "storage", storage: "local", node: "pve", status: "available", disk: pct, maxdisk: 100 }]);
    expect(await (await call("GET", "/api/alerts/push/key")).json()).toEqual({ publicKey: "pub" });
    expect((await call("POST", "/api/alerts/push/subscription", { endpoint: "https://evil.test/x", keys: SUB.keys })).status).toBe(400);
    expect((await call("POST", "/api/alerts/push/subscription", SUB)).status).toBe(200);
    expect(await (await call("POST", "/api/alerts/push/status", { endpoint: SUB.endpoint })).json()).toMatchObject({ subscribed: true, devices: 1 });

    await alerts.check();
    expect(sent).toEqual([]);
    pct = 96;
    await alerts.check();
    await alerts.check();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([
      { endpoint: SUB.endpoint, payload: { title: "Storage local at 96%", body: expect.stringContaining("96% full"), url: "/storage/local?host=default" }, urgency: "high" },
    ]);
    const list = (await (await call("GET", "/api/alerts")).json()) as { open: { id: string; url: string }[]; pveReachable: boolean };
    expect(list.open).toHaveLength(1);
    expect(list.open[0]).not.toHaveProperty("clearStreak");
    expect(list.pveReachable).toBe(true);

    expect(await (await call("POST", "/api/alerts/test", { endpoint: SUB.endpoint })).json()).toEqual({ sent: 1, failed: 0, removed: 0 });
    setReject(410);
    expect(await (await call("POST", "/api/alerts/test", {})).json()).toEqual({ sent: 0, failed: 1, removed: 1 });
    expect(store.data.subscriptions).toEqual([]);
    expect((await call("POST", "/api/alerts/test", {})).status).toBe(409);
  });

  it("says nothing about the temporary guest of a backup test, or its tasks", async () => {
    let status = "running";
    let tasks: unknown[] = [];
    const guest = (vmid: number, name: string) => ({ type: "qemu", vmid, name, node: "pve", status });
    const guests = [guest(104, "pp-test-0123456789ab"), guest(106, "web")];
    const coverage = { complete: true, storages: [], runs: [], guests: guests.map((g) => ({ ...g, template: false, skipped: false, last: null, unread: false })) };
    const { alerts } = await setup(() => guests.map((g) => ({ ...g, status })), [], {}, undefined, {
      tasks: () => tasks,
      copies: () => [{ vmid: 104, name: null, from: Date.now() - 60_000, to: null }],
      backups: { get: async () => coverage } as unknown as BackupCoverage,
    });
    await alerts.check();
    status = "stopped";
    const end = Math.floor(Date.now() / 1000) + 5;
    tasks = [104, 106].map((id) => ({ upid: `UPID:pve:${id}:`, type: "qmstart", id: String(id), node: "pve", starttime: end - 2, endtime: end, status: "start failed" }));
    await alerts.check();
    expect(alerts.list().open.map((a) => a.title).sort()).toEqual(["Task failed: qmstart web (VM 106)", "web has no backup", "web stopped unexpectedly"]);
  });

  it("does not call a batch of resolves and reminders new alerts", async () => {
    let pct = 50;
    const { alerts, call, sent, store } = await setup(() => [1, 2, 3, 4].map((i) => ({ type: "storage", storage: `s${i}`, node: "pve", status: "available", disk: pct, maxdisk: 100 })));
    store.data.settings.notifyResolved = true;
    await call("POST", "/api/alerts/push/subscription", SUB);
    await alerts.check();
    for (pct of [99, 99, 50, 50]) await alerts.check();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((s) => (s.payload as { title: string }).title)).toEqual(["4 new alerts", "4 alert updates"]);
  });

  it("lists subscribed devices without endpoints or keys, and removes them by id", async () => {
    const { call, store } = await setup(() => []);
    const cookie = { cookie: `pp_session=${signSession(loadConfig(TEST_ENV).sessionKey)}`, "x-requested-with": "pocketpve" };
    const other = { ...SUB, endpoint: "https://fcm.googleapis.com/fcm/send/def" };
    await call("POST", "/api/alerts/push/subscription", SUB, { ...cookie, "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile Safari/537.36" });
    await call("POST", "/api/alerts/push/subscription", other);
    const status = async () => (await call("POST", "/api/alerts/push/status", { endpoint: SUB.endpoint })).text();
    const text = await status();
    expect(text).not.toMatch(/fcm|p256dh/);
    expect(text).not.toContain(AUTH);
    const { list } = JSON.parse(text) as { list: { id: string; device: string; createdAt: number; current: boolean }[] };
    expect(list.map((d) => [d.device, d.current])).toEqual([["Unknown device", false], ["Android Chrome", true]]);
    expect(list.every((d) => d.id && d.createdAt > 0)).toBe(true);
    // Subscribing again keeps the id.
    await call("POST", "/api/alerts/push/subscription", SUB);
    expect(store.data.subscriptions.find((s) => s.endpoint === SUB.endpoint)!.id).toBe(list[1]!.id);

    // A write: it needs the session and the app's header.
    expect((await call("DELETE", `/api/alerts/push/devices/${list[0]!.id}`, undefined, { cookie: cookie.cookie })).status).toBe(403);
    expect((await call("DELETE", "/api/alerts/push/devices", undefined, {})).status).not.toBe(200);
    expect((await call("DELETE", `/api/alerts/push/devices/${list[0]!.id}`)).status).toBe(200);
    expect((await call("DELETE", `/api/alerts/push/devices/${list[0]!.id}`)).status).toBe(404);
    expect(store.data.subscriptions.map((s) => s.endpoint)).toEqual([SUB.endpoint]);
    expect(await (await call("DELETE", "/api/alerts/push/devices")).json()).toEqual({ removed: 1 });
    expect(store.data.subscriptions).toEqual([]);
  });

  it("ends the other devices' notifications with their sessions", async () => {
    const { call, store } = await setup(() => [], [], { APP_PASSWORD: "correct horse battery" });
    const config = loadConfig({ ...TEST_ENV, APP_PASSWORD: "correct horse battery" });
    const endpoints = () => store.data.subscriptions.map((s) => s.endpoint);
    const other = { ...SUB, endpoint: "https://fcm.googleapis.com/fcm/send/def" };
    const headers = () => ({ cookie: `pp_session=${signSession(config.sessionKey, Math.floor(Date.now() / 1000) + 1)}`, "x-requested-with": "pocketpve" });
    await call("POST", "/api/alerts/push/subscription", SUB, headers());
    await call("POST", "/api/alerts/push/subscription", other, headers());
    const out = (body: object) => call("POST", "/api/security/sign-out-others", { password: "correct horse battery", ...body }, headers());
    expect((await out({ endpoint: SUB.endpoint })).status).toBe(200);
    expect(endpoints()).toEqual([SUB.endpoint]);
    expect((await out({})).status).toBe(200);
    expect(endpoints()).toEqual([]);
  });

  it("loads older subscriptions, and drops all when the sign-in credentials change", async () => {
    const old = { endpoint: SUB.endpoint, keys: SUB.keys, createdAt: 5 };
    await writeFile(join(dir, STORE_FILE), JSON.stringify({ version: 1, vapid: keys(), subscriptions: [old] }));
    const first = await AlertStore.open(dir, keys, "session-key-one");
    expect(first.data.subscriptions).toEqual([{ ...old, id: expect.any(String), device: "Unknown device" }]);
    expect(await readFile(first.file, "utf8")).not.toContain("session-key-one");
    const same = await AlertStore.open(dir, keys, "session-key-one");
    expect(same.data.subscriptions).toEqual(first.data.subscriptions);
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    expect((await AlertStore.open(dir, keys, "session-key-two")).data.subscriptions).toEqual([]);
    expect(JSON.parse(await readFile(first.file, "utf8")).subscriptions).toEqual([]);
  });

  it("reads and validates settings over the API", async () => {
    const { call } = await setup(() => []);
    const put = await call("PUT", "/api/alerts/settings", { storage: { warnPct: 80, critPct: 90 } });
    expect(await put.json()).toMatchObject({ storage: { enabled: true, warnPct: 80, critPct: 90 } });
    const bad = await call("PUT", "/api/alerts/settings", { unreachable: { checks: 0 } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ message: "Invalid settings", errors: { "unreachable.checks": "must be a whole number from 1 to 60" } });
    expect(await (await call("DELETE", "/api/alerts/push/subscription", { endpoint: SUB.endpoint })).json()).toEqual({ removed: false });
  });

  it("answers 503 when the data directory is unusable", async () => {
    const config = loadConfig(TEST_ENV);
    const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: {} as Pve, rebootRequired: noReboot })));
    const app = createApp({ config, hosts, vnc: async () => ({ id: "x", password: "y" }), distDir: "/nonexistent", alerts: { unavailable: "Alerts are off" } });
    const res = await app.request("/api/alerts", { headers: { cookie: `pp_session=${signSession(config.sessionKey)}` } });
    expect(res.status).toBe(503);
  });

  it("checks every host, tags alerts with the host and links to it", async () => {
    const second: AlertHost = {
      id: "lab",
      name: "Lab",
      pve: fakePve(() => [{ type: "storage", storage: "tank", node: "lab1", status: "available", disk: 99, maxdisk: 100 }]),
      sensors: async () => ({ available: false, readings: [] }),
      rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: true, kernelPending: true, runningKernel: "7.0.1-1-pve", newestKernel: "7.0.2-1-pve" }) },
    };
    const { alerts, call, sent, store } = await setup(() => [], [second]);
    await call("POST", "/api/alerts/push/subscription", SUB);
    await alerts.check();
    await new Promise((r) => setTimeout(r, 10));
    const list = (await (await call("GET", "/api/alerts")).json()) as { open: { id: string; host: string; hostName: string; url: string; title: string }[]; hosts: { id: string }[] };
    expect(list.hosts.map((h) => h.id)).toEqual(["default", "lab"]);
    expect(list.open.map((a) => [a.host, a.hostName, a.title, a.url]).sort()).toEqual([
      ["lab", "Lab", "Reboot required", "/node?tab=updates&host=lab"],
      ["lab", "Lab", "Storage tank at 99%", "/storage/tank?host=lab"],
    ]);
    expect(list.open[0]?.id.startsWith("lab/")).toBe(true);
    expect(sent.map((s) => (s.payload as { title: string; url: string }).title).sort()).toEqual(["Lab: Reboot required", "Lab: Storage tank at 99%"]);
    expect(Object.keys(store.data.engines).sort()).toEqual(["default", "lab"]);
  });

  it("reads the hosts in parallel, so a slow one does not hold up the others, and never overlaps runs", async () => {
    let releaseSlow: () => void = () => {};
    let slowCalls = 0;
    const slow: AlertHost = {
      id: "slow",
      name: "Slow",
      pve: {
        ...fakePve(() => []),
        request: async (_m, path) => {
          if (path === "cluster/resources") {
            slowCalls++;
            await new Promise<void>((r) => (releaseSlow = r));
          }
          return { status: 200, data: [] };
        },
      },
      sensors: async () => ({ available: false, readings: [] }),
      rebootRequired: noReboot,
    };
    const { alerts, call } = await setup(() => [], [slow]);
    const run = alerts.check();
    expect(alerts.check()).toBe(run); // a second check joins the running one
    await new Promise((r) => setTimeout(r, 10));
    const list = (await (await call("GET", "/api/alerts")).json()) as { hosts: { id: string; checkedAt: number | null }[] };
    expect(list.hosts.find((h) => h.id === "default")?.checkedAt).not.toBeNull(); // done while "slow" still waits
    expect(list.hosts.find((h) => h.id === "slow")?.checkedAt).toBeNull();
    releaseSlow();
    await run;
    expect(slowCalls).toBe(1);
  });

  it("reuses a cluster/resources answer the overview or a phone got moments ago", async () => {
    const config = loadConfig(TEST_ENV);
    const calls: string[] = [];
    const pve: Pve = {
      ...fakePve(() => []),
      request: async (_m, path) => {
        calls.push(path);
        return { status: 200, data: [] };
      },
    };
    const store = await AlertStore.open(dir, keys);
    store.data.settings = { ...DEFAULT_SETTINGS, smart: { enabled: false }, temperature: { enabled: false, threshold: "crit" } };
    const [host] = config.hosts.map((h) => makeHost(h, { pve, rebootRequired: noReboot }));
    await host!.pve.request("GET", "cluster/resources", { maxAgeMs: 1500 }); // the passthrough
    const alerts = createAlerts({ hosts: [host!], store, vapidSubject: config.vapidSubject });
    await alerts.check();
    expect(calls).toEqual(["cluster/resources", "cluster/tasks"]);
  });

  it("sends an agent's approval request to every channel and every device", async () => {
    const store = await AlertStore.open(dir, keys);
    await store.data.subscriptions.push({ endpoint: SUB.endpoint, keys: SUB.keys, createdAt: 1, id: "x", device: "Unknown device" });
    const sent: string[] = [];
    const dispatched: unknown[] = [];
    const notifier = { dispatch: (m: unknown[]) => dispatched.push(...m), setSummarySource: () => {}, start: () => {}, stop: () => {} };
    const alerts = createAlerts({
      hosts: [{ id: "home", name: "Home", pve: fakePve(() => []), sensors: async () => ({ available: false, readings: [] }), rebootRequired: noReboot }],
      store,
      vapidSubject: "https://x.test",
      send: (async (_s: unknown, payload: string) => {
        sent.push(payload);
        return { statusCode: 201, body: "", headers: {} };
      }) as unknown as Send,
      notifier: notifier as never,
    });
    alerts.notify({ title: "Approval needed", body: "Agent 'hermes' wants to reboot CT 112", url: "/approvals?id=x" });
    await new Promise((r) => setTimeout(r, 10));
    expect(dispatched).toEqual([{ kind: "open", severity: "critical", title: "Approval needed", body: "Agent 'hermes' wants to reboot CT 112", path: "/approvals?id=x" }]);
    expect(sent.map((p) => JSON.parse(p).url)).toEqual(["/approvals?id=x"]);
  });

  it("adds the host before the fragment of a path", () => {
    expect(withHostParam("/x?tab=a#h", "lab")).toBe("/x?tab=a&host=lab#h");
  });

  describe("acknowledge, snooze, dismiss and mute", () => {
    type Listed = { id: string; host: string; rule: string; title: string; ackedAt: number | null; snoozedUntil: number | null; mutable: boolean; subjectLabel: string | null };
    type List = { open: Listed[]; acknowledged: Listed[]; snoozed: Listed[]; recent: (Listed & { closedBy: string | null })[]; hosts: { id: string; open: number; critical: number }[] };
    const rebootHost = (id: string, name: string, extra: unknown[] = []): AlertHost => ({
      id,
      name,
      pve: fakePve(() => extra),
      sensors: async () => ({ available: false, readings: [] }),
      rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: true }) },
    });

    it("acknowledges and snoozes one host's alert without touching the other host", async () => {
      let t = Date.UTC(2026, 10, 20, 9);
      const { alerts, call, sent } = await setup(() => [], [rebootHost("office", "Office"), rebootHost("branch", "Branch")], {}, () => t);
      await call("POST", "/api/alerts/push/subscription", SUB);
      await alerts.check();
      await new Promise((r) => setTimeout(r, 10));
      expect(sent).toHaveLength(2);
      let list = (await (await call("GET", "/api/alerts")).json()) as List;
      const home = list.open.find((a) => a.host === "office")!;
      const branch = list.open.find((a) => a.host === "branch")!;
      expect(home).toMatchObject({ mutable: true, subjectLabel: "Reboot alerts" });

      const ack = await call("POST", "/api/alerts/ack", { id: home.id });
      expect(ack.status).toBe(200);
      expect(await ack.json()).toMatchObject({ id: home.id, ackedAt: t });
      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open.map((a) => a.id)).toEqual([branch.id]);
      expect(list.acknowledged.map((a) => a.id)).toEqual([home.id]);
      expect(list.hosts.map((h) => [h.id, h.open])).toEqual([["default", 0], ["office", 0], ["branch", 1]]);

      expect((await call("POST", "/api/alerts/snooze", { id: branch.id, duration: "2h" })).status).toBe(400);
      expect((await call("POST", "/api/alerts/snooze", { id: branch.id, duration: "1h" })).status).toBe(200);
      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open).toEqual([]);
      expect(list.snoozed.map((a) => [a.id, a.snoozedUntil])).toEqual([[branch.id, t + 3600_000]]);

      t += 30 * 60_000;
      await alerts.check();
      t += 31 * 60_000;
      await alerts.check();
      await new Promise((r) => setTimeout(r, 10));
      expect(sent.map((s) => (s.payload as { title: string }).title).slice(2)).toEqual(["Branch: Still: Reboot required"]);
      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open.map((a) => a.id)).toEqual([branch.id]);
      expect(list.acknowledged.map((a) => a.id)).toEqual([home.id]); // office untouched

      expect((await call("POST", "/api/alerts/dismiss", { id: branch.id })).status).toBe(409); // a condition
      expect((await call("POST", "/api/alerts/ack", { id: "branch/nope" })).status).toBe(404);
      expect((await call("POST", "/api/alerts/ack", { id: "nohost/x" })).status).toBe(404);
      expect((await call("POST", "/api/alerts/ack", {})).status).toBe(400);
    });

    it("mutes the subject on its host only, lists it in settings, closes the alert and unmutes", async () => {
      const { alerts, call, store } = await setup(() => [], [rebootHost("office", "Office"), rebootHost("branch", "Branch", [{ type: "storage", storage: "local-lvm", node: "branch", status: "available", disk: 93, maxdisk: 100 }])]);
      await alerts.check();
      let list = (await (await call("GET", "/api/alerts")).json()) as List;
      const storage = list.open.find((a) => a.rule === "storage")!;
      expect(storage.subjectLabel).toBe("local-lvm on branch");
      const res = await call("POST", "/api/alerts/mute", { id: list.open.find((a) => a.host === "office")!.id });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ mute: { host: "office", rule: "rebootRequired", subject: "reboot", label: "Reboot alerts" } });
      await call("POST", "/api/alerts/mute", { id: storage.id });
      await call("POST", "/api/alerts/mute", { id: storage.id }); // twice: still one entry

      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open.map((a) => [a.host, a.rule])).toEqual([["branch", "rebootRequired"]]);
      expect(list.recent.map((a) => [a.host, a.rule, a.closedBy]).sort()).toEqual([
        ["branch", "storage", "muted"],
        ["office", "rebootRequired", "muted"],
      ]);
      await alerts.check();
      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open).toHaveLength(1); // not raised again

      const settings = (await (await call("GET", "/api/alerts/settings")).json()) as { muted: { host: string; rule: string }[] };
      expect(settings.muted.map((m) => [m.host, m.rule])).toEqual([["office", "rebootRequired"], ["branch", "storage"]]);
      // Unmute: PUT the list without the entry.
      const put = await call("PUT", "/api/alerts/settings", { muted: settings.muted.filter((m) => m.host !== "office") });
      expect(put.status).toBe(200);
      expect((await call("PUT", "/api/alerts/settings", { muted: [{ host: "x", rule: "unreachable", subject: "y" }] })).status).toBe(400);
      expect(store.data.settings.muted).toHaveLength(1);
      await alerts.check();
      list = (await (await call("GET", "/api/alerts")).json()) as List;
      expect(list.open.map((a) => a.host).sort()).toEqual(["branch", "office"]);
    });

    it("leaves acknowledged and snoozed alerts out of the overview's counts and items", async () => {
      type Ov = { hosts: { id: string; alerts: { open: number; critical: number; items: { id: string }[] } | null }[] };
      const full = () => [{ type: "storage", storage: "local", node: "pve", status: "available", disk: 99, maxdisk: 100 }];
      for (const action of [null, "ack", "snooze"] as const) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
        dir = await mkdtemp(join(tmpdir(), "pp-alerts-")); // a fresh store each round
        const { alerts, call } = await setup(full);
        await alerts.check();
        const { open } = (await (await call("GET", "/api/alerts")).json()) as List;
        if (action) await call("POST", `/api/alerts/${action}`, { id: open[0]!.id, duration: "1h" });
        const ov = (await (await call("GET", "/api/overview")).json()) as Ov;
        const n = action ? 0 : 1;
        expect(ov.hosts[0]?.alerts, String(action)).toMatchObject({ open: n, critical: n });
        expect(ov.hosts[0]?.alerts?.items, String(action)).toHaveLength(n);
      }
    });

    it("honours a mute saved while a check is waiting for Proxmox", async () => {
      let gate: Promise<void> | null = null;
      let release = () => {};
      const slow: AlertHost = {
        ...rebootHost("lab", "Lab"),
        rebootRequired: { read: async () => unavailable(1) },
        pve: {
          ...fakePve(() => [{ type: "storage", storage: "tank", node: "lab1", status: "available", disk: 99, maxdisk: 100 }]),
          request: async (_m, path) => {
            if (path === "cluster/resources") {
              await gate;
              return { status: 200, data: [{ type: "storage", storage: "tank", node: "lab1", status: "available", disk: 99, maxdisk: 100 }] };
            }
            if (path === "cluster/tasks") return { status: 200, data: [] };
            throw new PveError(404, "nope");
          },
        },
      };
      const { alerts, call, sent } = await setup(() => [], [slow]);
      await call("POST", "/api/alerts/push/subscription", SUB);
      await alerts.check();
      const { open } = (await (await call("GET", "/api/alerts")).json()) as List;
      gate = new Promise((r) => (release = r));
      const checking = alerts.check();
      await new Promise((r) => setTimeout(r, 5)); // the check now waits for cluster/resources
      expect((await call("POST", "/api/alerts/mute", { id: open[0]!.id })).status).toBe(200);
      release();
      await checking;
      await new Promise((r) => setTimeout(r, 10));
      expect(((await (await call("GET", "/api/alerts")).json()) as List).open).toEqual([]);
      expect(sent).toHaveLength(1); // only the first open, no re-raise
    });

    it("are app state, so READ_ONLY does not refuse them, and they need the CSRF header", async () => {
      const { alerts, call } = await setup(() => [], [rebootHost("lab", "Lab")], { READ_ONLY: "1" });
      await alerts.check();
      const { open } = (await (await call("GET", "/api/alerts")).json()) as List;
      expect((await call("POST", "/api/alerts/ack", { id: open[0]!.id }, { cookie: "x" })).status).toBe(403);
      expect((await call("POST", "/api/alerts/ack", { id: open[0]!.id })).status).toBe(200);
      expect((await call("POST", "/api/alerts/mute", { id: open[0]!.id })).status).toBe(200);
    });
  });

  describe("failed SMART and backup reads", () => {
    const MIN = 60_000;

    async function reads() {
      let t = Date.UTC(2026, 10, 20, 9);
      const host = { up: true, smartError: null as string | null, backupError: null as string | null };
      const count = { smart: 0, backups: 0 };
      const pve: Pve = {
        ...fakePve(() => []),
        request: async (_m, path) => {
          if (path === "cluster/resources") {
            if (!host.up) throw new PveError(595, "no route to host");
            return { status: 200, data: [] };
          }
          if (path === "nodes/pve/disks/list") {
            count.smart++;
            if (host.smartError) throw new PveError(596, host.smartError);
            return { status: 200, data: [{ devpath: "/dev/sda", serial: "S1", health: "FAILED" }] };
          }
          if (path === "cluster/tasks") return { status: 200, data: [] };
          throw new PveError(404, "nope");
        },
      };
      const backups = {
        get: async () => {
          count.backups++;
          if (host.backupError) throw new Error(host.backupError);
          return { guests: [], storages: [], complete: true, runs: [] };
        },
      };
      const store = await AlertStore.open(dir, keys);
      store.data.settings = { ...DEFAULT_SETTINGS, temperature: { enabled: false, threshold: "crit" } };
      const alerts = createAlerts({
        hosts: [{ id: "home", name: "Home", pve, sensors: async () => ({ available: false, readings: [] }), rebootRequired: noReboot }],
        store,
        vapidSubject: "https://x.test",
        sharedMaxAgeMs: 0,
        now: () => t,
        backups: backups as never,
      });
      /** One check `ms` after the previous one. */
      const after = async (ms: number) => {
        t += ms;
        await alerts.check();
      };
      return { host, count, after, store };
    }

    const kinds = [
      { read: "smart", error: "smartError", label: "SMART", every: SMART_MS },
      { read: "backups", error: "backupError", label: "backup coverage", every: BACKUPS_MS },
    ] as const;

    for (const { read, error, label, every } of kinds) {
      it(`retries a failed ${label} read after 5 minutes, then keeps the normal interval`, async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
        const { host, count, after } = await reads();
        host[error] = "timeout";
        await after(0);
        await after(MIN);
        await after(RETRY_MS - MIN - 1);
        expect(count[read]).toBe(1);
        await after(1);
        expect(count[read]).toBe(2);
        host[error] = null;
        await after(RETRY_MS);
        expect(count[read]).toBe(3);
        await after(every - 1);
        expect(count[read]).toBe(3);
        await after(1);
        expect(count[read]).toBe(4);
        vi.restoreAllMocks();
      });

      it(`logs a failing ${label} read once, again when the message changes, and on recovery`, async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        const { host, after } = await reads();
        host[error] = "timeout";
        await after(0);
        await after(RETRY_MS);
        await after(RETRY_MS);
        expect(warn.mock.calls).toEqual([[`alerts: home: ${label} read failed: timeout`]]);
        host[error] = "refused";
        await after(RETRY_MS);
        expect(warn.mock.calls.slice(1)).toEqual([[`alerts: home: ${label} read failed: refused`]]);
        expect(log).not.toHaveBeenCalled();
        host[error] = null;
        await after(RETRY_MS);
        await after(every);
        expect(log.mock.calls).toEqual([[`alerts: home: ${label} read working again`]]);
        expect(warn).toHaveBeenCalledTimes(2);
        vi.restoreAllMocks();
      });
    }

    it("keeps an open SMART alert open while the reads fail", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { host, after, store } = await reads();
      const open = () => store.data.engines.home!.alerts.filter((a) => a.rule === "smart" && a.resolvedAt === null);
      await after(0);
      expect(open()).toHaveLength(1);
      host.smartError = "timeout";
      await after(SMART_MS);
      for (let i = 0; i < 12; i++) await after(RETRY_MS);
      expect(open()).toHaveLength(1);
      vi.restoreAllMocks();
    });

    it("reads a host that was unreachable on its first check after it returns", async () => {
      const { host, count, after } = await reads();
      host.up = false;
      await after(0);
      await after(MIN);
      expect(count).toEqual({ smart: 0, backups: 0 });
      host.up = true;
      await after(MIN);
      expect(count).toEqual({ smart: 1, backups: 1 });
    });
  });

  it("migrates alerts saved before acknowledge and snooze existed, keeping every field", async () => {
    const old = { id: "reboot@1", key: "reboot", rule: "rebootRequired", severity: "warning", title: "Reboot required", body: "b", url: "/node", firstSeen: 1, resolvedAt: null, extra: 7 };
    await writeFile(
      join(dir, STORE_FILE),
      JSON.stringify({ vapid: { publicKey: "p", privateKey: "k" }, subscriptions: [{ endpoint: SUB.endpoint, keys: SUB.keys, createdAt: 1 }], settings: { notifyResolved: true }, engines: { home: { alerts: [old, { bogus: true }] } } }),
    );
    const store = await AlertStore.open(dir, keys);
    expect(store.data.engines.home?.alerts).toEqual([{ ...old, ackedAt: null, snoozedUntil: null }]);
    expect(store.data.settings).toMatchObject({ notifyResolved: true, muted: [] });
    expect(store.data.subscriptions).toHaveLength(1);
    const saved = JSON.parse(await readFile(store.file, "utf8"));
    expect(saved.engines.home.alerts[0]).toMatchObject({ extra: 7, ackedAt: null, snoozedUntil: null });
    expect(normalizeSettings({ muted: [{ host: "h", rule: "storage", subject: "n/s" }, { host: "h", rule: "nope", subject: "x" }, "junk"] }).muted).toEqual([
      { host: "h", rule: "storage", subject: "n/s", label: "n/s", createdAt: 0 },
    ]);
  });
});

