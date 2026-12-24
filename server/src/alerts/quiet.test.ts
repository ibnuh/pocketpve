/**
 * Quiet hours end to end: the real checker, store and notifier with a fake Proxmox, a fake
 * clock and captured deliveries.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { PveError, type Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { Notifier } from "./channels/notifier.ts";
import type { Send } from "./push.ts";
import { inQuietHours, MAX_HELD, hold } from "./quiet.ts";
import { createAlerts } from "./service.ts";
import { applySettingsPatch, normalizeSettings } from "./settings.ts";
import { AlertStore } from "./store.ts";
import { DEFAULT_SETTINGS, type HeldState } from "./types.ts";

const night = { enabled: true, start: "22:00", end: "07:00" };
/** Local time on January `day`. */
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

describe("the quiet window", () => {
  it("crosses midnight, includes its start and not its end", () => {
    expect(inQuietHours(night, at(1, 21, 59))).toBe(false);
    for (const t of [at(1, 22), at(1, 23, 59), at(2, 0), at(2, 6, 59)]) expect(inQuietHours(night, t)).toBe(true);
    expect(inQuietHours(night, at(2, 7))).toBe(false);
    const nap = { enabled: true, start: "13:00", end: "14:00" };
    expect([at(1, 12, 59), at(1, 13), at(1, 13, 59), at(1, 14)].map((t) => inQuietHours(nap, t))).toEqual([false, true, true, false]);
    expect(inQuietHours({ ...night, enabled: false }, at(1, 23))).toBe(false);
  });

  it("follows the local clock over DST changes", () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      // 2026-03-29: 02:00 jumps to 03:00. 2026-10-25: 03:00 falls back to 02:00.
      expect(inQuietHours(night, Date.parse("2026-03-29T04:59:00Z"))).toBe(true); // 06:59 CEST
      expect(inQuietHours(night, Date.parse("2026-03-29T05:00:00Z"))).toBe(false); // 07:00 CEST
      expect(inQuietHours(night, Date.parse("2026-10-25T05:59:00Z"))).toBe(true); // 06:59 CET
      expect(inQuietHours(night, Date.parse("2026-10-25T06:00:00Z"))).toBe(false); // 07:00 CET
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("refuses a start equal to the end and bad times, and resets them when stored", () => {
    expect(applySettingsPatch(DEFAULT_SETTINGS, { quietHours: { start: "07:00" } })).toEqual({ errors: { "quietHours.end": "must differ from the start" } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { quietHours: { end: "24:00" } })).toEqual({ errors: { "quietHours.end": "must be a time like 07:00" } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { quietHours: { enabled: true } })).toMatchObject({ settings: { quietHours: night } });
    expect(normalizeSettings({ quietHours: { enabled: true, start: "08:00", end: "08:00" } }).quietHours).toEqual(DEFAULT_SETTINGS.quietHours);
    expect(normalizeSettings({}).quietHours.enabled).toBe(false);
  });

  it("bounds what it holds", () => {
    const held: HeldState = { items: [], dropped: 0 };
    for (let i = 0; i <= MAX_HELD; i++) hold(held, "h", { kind: "open", severity: "warning", alertId: `a${i}`, title: "t", body: "", url: "/" }, false);
    expect(held.items).toHaveLength(MAX_HELD);
    expect(held.dropped).toBe(1);
  });
});

describe("holding and summing up", () => {
  const env = {
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "correct horse",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  };
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pp-quiet-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  /** Storage name to percent full: 91 is a warning, 96 critical, 50 clear. */
  const pct: Record<string, number> = {};
  const pve: Pve = {
    request: async (_m, path) => {
      if (path === "cluster/resources")
        return { status: 200, data: Object.entries(pct).map(([storage, disk]) => ({ type: "storage", storage, node: "pve", status: "available", disk, maxdisk: 100 })) };
      if (path === "cluster/tasks") return { status: 200, data: [] };
      throw new PveError(404, "nope");
    },
    websocket: () => {
      throw new Error("unused");
    },
    localNode: async () => "pve",
    close: async () => {},
  };
  let clock = 0;
  let pushed: { title: string; body: string }[] = [];
  let posted: { channel: string; title: string; body: string }[] = [];

  beforeEach(() => {
    for (const k of Object.keys(pct)) delete pct[k];
    Object.assign(pct, { a: 50, b: 50, c: 50 });
    clock = at(1, 21);
    pushed = [];
    posted = [];
  });

  /** A server process on `dir`: calling it again is a restart. */
  async function boot() {
    const config = loadConfig(env);
    const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(1), invalidate: () => {} } })));
    const store = await AlertStore.open(dir, () => ({ publicKey: "pub", privateKey: "priv" }));
    const notifier = await Notifier.open({
      dir,
      send: {
        now: () => clock,
        sleep: async () => {},
        fetch: async (url, init) => {
          const b = JSON.parse(String(init.body)) as { title: string; body: string };
          posted.push({ channel: new URL(url).pathname.slice(1), title: b.title, body: b.body });
          return new Response(null);
        },
      },
    });
    const send: Send = async (_s, payload) => (pushed.push(JSON.parse(payload)), { statusCode: 201, body: "", headers: {} });
    const alerts = createAlerts({ hosts: hosts.list, store, vapidSubject: config.vapidSubject, send, sharedMaxAgeMs: 0, notifier, now: () => clock });
    const run = async (time?: number) => {
      if (time !== undefined) clock = time;
      await alerts.check();
      await notifier.idle();
      await new Promise((r) => setTimeout(r, 5));
    };
    return { alerts, notifier, store, run };
  }

  async function start() {
    const s = await boot();
    s.store.data.settings = { ...DEFAULT_SETTINGS, smart: { enabled: false }, temperature: { enabled: false, threshold: "crit" }, storageForecast: { ...DEFAULT_SETTINGS.storageForecast, enabled: false }, quietHours: night };
    s.store.data.subscriptions = [{ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "p", auth: "a" }, createdAt: 0, id: "x", device: "Unknown device" }];
    await s.store.save();
    await s.notifier.update("webhook", { url: "https://hooks.example.com/all", enabled: true, sendResolved: true });
    await s.run();
    return s;
  }
  const titles = () => posted.map((p) => p.title);
  const alertId = (s: Awaited<ReturnType<typeof boot>>, name: string) => s.alerts.list().open.find((a) => a.title.startsWith(`Storage ${name} `))!.id;

  it("holds warnings, shows the alert at once, and sends one message at the end", async () => {
    const s = await start();
    pct.a = 91;
    pct.b = 92;
    pct.c = 93;
    await s.run(at(1, 23));
    expect(s.alerts.list().open).toHaveLength(3);
    expect(posted).toEqual([]);
    expect(pushed).toEqual([]);

    await s.alerts.act(alertId(s, "b"), { type: "ack" });
    pct.c = 50;
    await s.run(at(2, 2));
    await s.run(at(2, 2, 1));
    expect(posted).toEqual([]);

    await s.run(at(2, 7));
    expect(titles()).toEqual(["Quiet hours over: 1 still open, 1 came and went"]);
    expect(posted[0]!.body).toBe("Still open:\n• Storage a at 91%\n\n1 alert came and went during quiet hours.");
    expect(pushed.map((p) => p.title)).toEqual(["Quiet hours over: 1 still open, 1 came and went"]);
    await s.run(at(2, 7, 1));
    expect(posted).toHaveLength(1);
    expect(s.store.data.held.items).toEqual([]);
  });

  it("sends nothing when nothing was held, and leaves out snoozed and muted alerts", async () => {
    const s = await start();
    await s.run(at(1, 23));
    await s.run(at(2, 7));
    expect(posted).toEqual([]);

    pct.a = 91;
    pct.b = 92;
    await s.run(at(2, 23));
    await s.alerts.act(alertId(s, "a"), { type: "snooze", duration: "1d" });
    await s.alerts.mute(alertId(s, "b"));
    await s.run(at(3, 7));
    expect(posted).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it("survives a restart inside the window and one across its end, sending once", async () => {
    let s = await start();
    pct.a = 91;
    await s.run(at(1, 23));
    s = await boot();
    await s.run(at(2, 3));
    expect(posted).toEqual([]);
    s = await boot();
    await s.run(at(2, 11));
    expect(titles()).toEqual(["Quiet hours over: 1 still open"]);
    s = await boot();
    await s.run(at(2, 11, 1));
    expect(posted).toHaveLength(1);
  });

  it("neither loses nor repeats it when the clock jumps", async () => {
    const s = await start();
    pct.a = 91;
    await s.run(at(1, 23));
    await s.run(at(1, 20)); // set back to before the window
    await s.run(at(1, 23, 30));
    await s.run(at(2, 8));
    expect(titles()).toEqual(["Quiet hours over: 1 still open"]);
  });

  it("sends a held warning that turns critical at once and does not repeat it", async () => {
    const s = await start();
    pct.a = 91;
    await s.run(at(1, 23));
    pct.a = 96;
    await s.run(at(2, 1));
    expect(titles()).toEqual(["Storage a at 96%"]);
    expect(pushed).toHaveLength(1);
    await s.run(at(2, 7));
    expect(posted).toHaveLength(1);
  });

  it("sends it at once when the escalation falls on the end of the window", async () => {
    const s = await start();
    pct.a = 91;
    await s.run(at(1, 23));
    pct.a = 96;
    await s.run(at(2, 7));
    expect(titles()).toEqual(["Storage a at 96%"]);
  });

  it("holds the resolve of an announced critical alert, but never sends one for an unannounced alert", async () => {
    const s = await start();
    await s.notifier.update("gotify", { url: "https://gotify.example.com/noresolve", secrets: { appToken: "t" }, enabled: true, minSeverity: "critical" });
    s.store.data.settings.notifyResolved = false;
    pct.a = 96;
    await s.run(at(1, 23));
    expect(posted.map((p) => p.channel).sort()).toEqual(["all", "noresolve/message"]);
    posted = [];
    pushed = [];

    pct.a = 50;
    pct.b = 91;
    await s.run(at(2, 1));
    await s.run(at(2, 1, 1));
    pct.b = 50;
    await s.run(at(2, 2));
    await s.run(at(2, 2, 1));
    expect(posted).toEqual([]);

    await s.run(at(2, 7));
    // The critical-only channel without "send resolves" hears nothing; push has resolves off.
    expect(posted).toEqual([{ channel: "all", title: "Quiet hours over: 1 came and went, 1 resolved", body: "1 alert came and went during quiet hours.\n\nResolved:\n• Storage a at 96%" }]);
    expect(pushed.map((p) => p.title)).toEqual(["Quiet hours over: 1 came and went"]);
  });

  it("sends the morning resolve only for what the window end finds, not again with that check", async () => {
    const s = await start();
    s.store.data.settings.notifyResolved = true;
    pct.a = 91;
    await s.run(at(1, 23));
    pct.a = 50;
    await s.run(at(2, 6, 59));
    await s.run(at(2, 7)); // the alert resolves in the same check that ends the window
    expect(titles()).toEqual(["Quiet hours over: 1 came and went"]);
    expect(pushed).toHaveLength(1);
  });

  it("lets agent notices and test buttons through", async () => {
    const s = await start();
    clock = at(1, 23);
    s.alerts.notify({ title: "An agent token was made", body: "b", url: "/settings" });
    await s.notifier.idle();
    await s.notifier.test("webhook");
    await s.alerts.test();
    expect(titles()).toEqual(["An agent token was made", "PocketPVE test"]);
    expect(pushed.map((p) => p.title)).toEqual(["An agent token was made", "PocketPVE test"]);
  });

  it("sends what was held on the next check once quiet hours are turned off", async () => {
    const s = await start();
    pct.a = 91;
    await s.run(at(1, 23));
    await s.alerts.updateSettings({ quietHours: { enabled: false } });
    await s.run(at(1, 23, 5));
    expect(titles()).toEqual(["Quiet hours over: 1 still open"]);
  });
});
