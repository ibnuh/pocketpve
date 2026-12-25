/**
 * The channel routes end to end, and the promise behind them: no secret ever appears in an
 * API answer, the activity log or the server log, also when a delivery fails with a server
 * that echoes what it got or an error that quotes the URL.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLog } from "../../activity/log.ts";
import { createApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { createHostRegistry, makeHost } from "../../hosts.ts";
import { PveError, type Pve } from "../../pve.ts";
import { unavailable } from "../../reboot.ts";
import { alertRoutes, type AlertsDep } from "../../routes/alerts.ts";
import { signSession } from "../../session.ts";
import { createAlerts } from "../service.ts";
import { AlertStore } from "../store.ts";
import { CHANNELS_FILE, Notifier } from "./notifier.ts";
import type { Send } from "../push.ts";
import type { Fetch } from "./send.ts";

const SECRETS = {
  ntfyToken: "S3CRET-ntfy-token-91a",
  ntfyPass: "S3CRET-ntfy-pass-82b",
  botToken: "123456:S3CRET-telegram-73c",
  appToken: "S3CRET-gotify-64d",
  smtpPass: "S3CRET-smtp-55e",
  headerValue: "S3CRET-header-46f",
  hmacKey: "S3CRET-hmac-37a",
};
const ALL = Object.values(SECRETS);
const leaks = (text: string) => ALL.filter((s) => text.includes(s) || text.includes(s.split(":").pop()!));

const env = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};

let pct = 97;
const pve: Pve = {
  request: async (_m, path) => {
    if (path === "cluster/resources") return { status: 200, data: [{ type: "storage", storage: "local", node: "pve", status: "available", disk: pct, maxdisk: 100 }] };
    if (path === "cluster/tasks") return { status: 200, data: [] };
    throw new PveError(404, "nope");
  },
  websocket: () => {
    throw new Error("unused");
  },
  localNode: async () => "pve",
  close: async () => {},
};

let dir: string;
beforeEach(async () => {
  pct = 97;
  dir = await mkdtemp(join(tmpdir(), "pp-chroutes-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

async function setup(fetchFn: Fetch, push?: Send) {
  const config = loadConfig(env);
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(1), invalidate: () => {} } })));
  const store = await AlertStore.open(dir, () => ({ publicKey: "pub", privateKey: "priv" }));
  const sentMail: unknown[] = [];
  const notifier = await Notifier.open({
    dir,
    send: {
      fetch: fetchFn,
      sleep: async () => {},
      sendMail: async (r) => {
        sentMail.push(r);
        throw Object.assign(new Error(`535 auth failed for ${SECRETS.smtpPass}`), { responseCode: 535 });
      },
    },
  });
  const alerts = createAlerts({ hosts: hosts.list, store, vapidSubject: config.vapidSubject, sharedMaxAgeMs: 0, notifier, ...(push ? { send: push } : {}) });
  const activity = await ActivityLog.open(dir);
  const app = createApp({ config, hosts, vnc: async () => ({ id: "x", password: "y" }), distDir: "/nonexistent", alerts, activity });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const answers: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { cookie, "x-requested-with": "pocketpve", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
    const text = await res.text();
    answers.push(`${method} ${path} ${res.status} ${text}`);
    return { status: res.status, json: () => JSON.parse(text) as Record<string, unknown> };
  };
  return { alerts, notifier, activity, call, answers, sentMail, store };
}

describe("channel routes", () => {
  it("answer 503 when the server runs without notification channels", async () => {
    const app = alertRoutes({ channels: undefined } as unknown as AlertsDep);
    for (const path of ["/channels", "/channels/ntfy", "/channels/ntfy/test", "/ping", "/ping/test"])
      for (const method of ["GET", "POST"]) expect((await app.request(path, { method })).status, `${method} ${path}`).toBe(503);
  });

  it("never sends a secret back: not in answers, the activity log or the server log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // Failure paths: an error that quotes the whole URL (Telegram's token is in it) and servers
    // that echo every header they got.
    const fetchFn: Fetch = async (url, init) => {
      if (url.includes("telegram")) throw Object.assign(new TypeError(`fetch failed for ${url}`), { cause: { code: "ECONNRESET", message: url } });
      return new Response(JSON.stringify({ youSent: init.headers, body: init.body }), { status: 401 });
    };
    const { alerts, notifier, activity, call, answers } = await setup(fetchFn);

    const put = async (kind: string, body: unknown) => {
      const r = await call("PUT", `/api/alerts/channels/${kind}`, body);
      expect(r.status).toBe(200);
      return r.json();
    };
    await put("ntfy", { topic: "pp-test", auth: "token", secrets: { token: SECRETS.ntfyToken, password: SECRETS.ntfyPass }, enabled: true, sendResolved: true });
    await put("telegram", { chatId: "42", secrets: { botToken: SECRETS.botToken }, enabled: true });
    await put("gotify", { url: "https://gotify.example.com", secrets: { appToken: SECRETS.appToken }, enabled: true });
    await put("email", {
      host: "smtp.example.com",
      username: "pp",
      from: "pp@example.com",
      to: "ops@example.com",
      secrets: { password: SECRETS.smtpPass },
      enabled: true,
    });
    const hook = await put("webhook", { url: "https://hooks.example.com/x", headerName: "X-Api-Key", secrets: { headerValue: SECRETS.headerValue, hmacKey: SECRETS.hmacKey }, enabled: true });
    expect((hook.channels as { kind: string; secrets: unknown }[]).find((c) => c.kind === "webhook")!.secrets).toEqual({ headerValue: true, hmacKey: true });
    // The URL and the topic are credentials too.
    expect(JSON.stringify(hook)).not.toContain("hooks.example.com/x");
    expect(JSON.stringify(hook)).not.toContain("pp-test");
    await call("PUT", "/api/alerts/channels", { appUrl: "https://pve.example.com", summary: { enabled: true, time: "08:00", channels: ["ntfy", "telegram", "email", "webhook", "gotify"] } });
    // A bad value is reported by field name, not echoed.
    const bad = await call("PUT", "/api/alerts/channels/ntfy", { topic: SECRETS.ntfyToken.replace(/-/g, " ") });
    expect(bad.status).toBe(400);

    for (const kind of ["ntfy", "telegram", "gotify", "email", "webhook"]) {
      const r = await call("POST", `/api/alerts/channels/${kind}/test`);
      expect(r.status).toBe(502);
      expect(r.json().message).toMatch(/^failed: (HTTP 401|network error \(ECONNRESET\)|SMTP 535)$/);
    }
    expect((await call("POST", "/api/alerts/summary/test")).status).toBe(502);

    // Real deliveries, with retries, through the checker.
    await alerts.check();
    await alerts.check();
    await notifier.idle();
    // A real delivery (not the test): its result replaced the test's.
    expect(notifier.data.channels.ntfy.last).toEqual({ at: expect.any(Number), ok: false, detail: "HTTP 401" });
    expect(notifier.data.channels.email.last).toEqual({ at: expect.any(Number), ok: false, detail: "SMTP 535" });

    await call("GET", "/api/alerts/channels");
    await call("GET", "/api/alerts");
    await call("GET", "/api/alerts/settings");
    await call("PUT", "/api/alerts/settings", { notifyResolved: true });
    const open = (await call("GET", "/api/alerts")).json().open as { id: string }[];
    await call("POST", "/api/alerts/mute", { id: open[0]!.id });
    // Clearing a secret, then removing a channel.
    await put("ntfy", { secrets: { password: null } });
    await call("DELETE", "/api/alerts/channels/gotify");

    await activity.flush();
    const events = (await call("GET", "/api/activity?limit=200")).json().events as { action: string; summary: string; fields?: Record<string, unknown> }[];
    expect(events.map((e) => e.summary)).toEqual(
      expect.arrayContaining([
        "Changed the ntfy channel (auth, enabled, password, sendResolved, token, topic)",
        "Changed the ntfy channel (password)",
        "Could not send a test to Telegram",
        "Removed the Gotify channel",
        "Changed notification settings (appUrl, summary)",
        "Could not send a test daily summary",
      ]),
    );
    const fileText = await readFile(join(dir, "activity.jsonl"), "utf8");

    expect(answers.length).toBeGreaterThan(15);
    expect(leaks(answers.join("\n"))).toEqual([]);
    expect(leaks(fileText)).toEqual([]);
    expect(leaks(JSON.stringify([...warn.mock.calls, ...error.mock.calls]))).toEqual([]);
    expect(leaks(await readFile(join(dir, "alerts.json"), "utf8"))).toEqual([]);
    // They are kept, server-side only.
    const stored = await readFile(join(dir, CHANNELS_FILE), "utf8");
    expect(stored).toContain(SECRETS.botToken);
  });

  it("sends resolves only to channels with 'send resolves' while push resolves are off", async () => {
    const got: { url: string; title: string }[] = [];
    const pushed: string[] = [];
    const { alerts, notifier, call, store } = await setup(
      async (url, init) => (got.push({ url, title: JSON.parse(String(init.body)).title ?? JSON.parse(String(init.body)).text }), new Response(null)),
      async (_s, payload) => (pushed.push(JSON.parse(payload).title), { statusCode: 201, body: "", headers: {} }),
    );
    store.data.subscriptions.push({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "p", auth: "a" }, createdAt: 0, id: "x", device: "Unknown device" });
    await call("PUT", "/api/alerts/channels/ntfy", { topic: "pp-a", enabled: true, sendResolved: true });
    await call("PUT", "/api/alerts/channels/gotify", { url: "https://gotify.example.com", secrets: { appToken: "t" }, enabled: true });
    await alerts.check();
    pct = 50;
    await alerts.check();
    await alerts.check();
    await notifier.idle();
    await new Promise((r) => setTimeout(r, 10));
    expect(pushed).toEqual(["Storage local at 97%"]);
    expect(got.filter((g) => g.url.startsWith("https://ntfy.sh")).map((g) => g.title)).toEqual(["Storage local at 97%", "Resolved: Storage local at 97%"]);
    expect(got.filter((g) => g.url.startsWith("https://gotify")).map((g) => g.title)).toEqual(["Storage local at 97%"]);
  });

  it("validates, 404s unknown channels and asks for missing fields before a test", async () => {
    const { call } = await setup(async () => new Response(null));
    expect((await call("PUT", "/api/alerts/channels/sms", {})).status).toBe(404);
    const r = await call("PUT", "/api/alerts/channels/telegram", { enabled: true });
    expect(r.status).toBe(400);
    expect(r.json().errors).toEqual({ "secrets.botToken": "is needed to turn the channel on", chatId: "is needed to turn the channel on" });
    const t = await call("POST", "/api/alerts/channels/gotify/test");
    expect(t.status).toBe(409);
    expect(t.json().message).toBe("Fill in url, appToken first");
    await call("PUT", "/api/alerts/channels/ntfy", { topic: "pp-x" });
    const ok = await call("POST", "/api/alerts/channels/ntfy/test");
    expect(ok.status).toBe(200);
    expect(ok.json().view).toMatchObject({ channels: expect.arrayContaining([expect.objectContaining({ kind: "ntfy", last: expect.objectContaining({ ok: true, test: true }) })]) });
    expect((await call("POST", "/api/alerts/summary/test")).status).toBe(409);
  });
});
