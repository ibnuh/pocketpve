import { createHmac } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluate } from "../engine.ts";
import { DEFAULT_SETTINGS, emptyState, type Alert, type Snapshot } from "../types.ts";
import { applyChannelPatch, applyGlobalPatch, defaultChannel, normalizeChannelsData, publicChannels, defaultChannelsData, type ChannelKind, type StoredChannel } from "./config.ts";
import { batchFor, CHANNELS_FILE, MAX_QUEUED, Notifier, wants } from "./notifier.ts";
import {
  buildEmail,
  buildGotify,
  buildNtfy,
  buildTelegram,
  buildWebhook,
  DeliveryError,
  linkFor,
  createNodemailerSend,
  mailError,
  MAX_RETRY_AFTER_MS,
  sendHttp,
  withRetry,
  type Fetch,
  type MailRequest,
  type Message,
} from "./send.ts";
import { buildSummary, localParts, summarizeHost, summaryDue } from "./summary.ts";

const msg = (over: Partial<Message> = {}): Message => ({
  kind: "open",
  severity: "critical",
  title: "Storage local-lvm at 96% · “proxmox”…",
  body: "local-lvm on proxmox is 96% full.",
  path: "/storage/local-lvm?host=home",
  ...over,
});

const ch = <K extends Parameters<typeof defaultChannel>[0]>(kind: K, patch: Record<string, unknown>): StoredChannel<K> => {
  const r = applyChannelPatch(kind, defaultChannel(kind), patch);
  if ("errors" in r) throw new Error(JSON.stringify(r.errors));
  return r.channel;
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pp-channels-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("request building", () => {
  it("ntfy: JSON to the server root, priority from severity, click link, tags, token or basic auth", () => {
    const c = ch("ntfy", { topic: "pp-test", tags: ["proxmox", "home"], auth: "token", secrets: { token: "tk_abc" } });
    const r = buildNtfy(c, msg(), "https://pve.example.com/storage/local-lvm?host=home");
    expect(r.url).toBe("https://ntfy.sh/");
    expect(r.headers).toMatchObject({ Authorization: "Bearer tk_abc", "Content-Type": "application/json" });
    expect(JSON.parse(r.body)).toEqual({
      topic: "pp-test",
      title: "Storage local-lvm at 96% · “proxmox”…",
      message: "local-lvm on proxmox is 96% full.",
      priority: 5,
      tags: ["rotating_light", "proxmox", "home"],
      click: "https://pve.example.com/storage/local-lvm?host=home",
    });
    expect(JSON.parse(buildNtfy(c, msg({ severity: "warning" }), null).body)).toMatchObject({ priority: 4, tags: ["warning", "proxmox", "home"] });
    expect(JSON.parse(buildNtfy(c, msg({ kind: "resolve" }), null).body)).toMatchObject({ priority: 2, tags: ["white_check_mark", "proxmox", "home"] });
    expect(JSON.parse(buildNtfy(c, msg(), null).body)).not.toHaveProperty("click");
    const basic = ch("ntfy", { server: "https://ntfy.example.com/", topic: "t", auth: "basic", username: "me", secrets: { password: "pw" } });
    const rb = buildNtfy(basic, msg(), null);
    expect(rb.url).toBe("https://ntfy.example.com/");
    expect(rb.headers.Authorization).toBe(`Basic ${Buffer.from("me:pw").toString("base64")}`);
    // Header values stay Latin-1: fetch would refuse "…" in a Title header.
    for (const v of Object.values(r.headers)) expect(/^[\x20-\x7e]*$/.test(v)).toBe(true);
  });

  it("telegram: plain text (no parse_mode) to sendMessage", () => {
    const c = ch("telegram", { chatId: "-1001234", secrets: { botToken: "123:ABC" } });
    const r = buildTelegram(c, msg(), "https://pve.example.com/x");
    expect(r.url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
    const body = JSON.parse(r.body);
    expect(body).toEqual({ chat_id: "-1001234", text: expect.stringContaining("Storage local-lvm at 96%"), disable_web_page_preview: true });
    expect(body).not.toHaveProperty("parse_mode");
    expect(body.text).toContain("https://pve.example.com/x");
  });

  it("gotify: token in X-Gotify-Key, never in the URL; click extras", () => {
    const c = ch("gotify", { url: "https://gotify.example.com/", secrets: { appToken: "AbCd" } });
    const r = buildGotify(c, msg({ severity: "warning" }), "https://pve.example.com/x");
    expect(r.url).toBe("https://gotify.example.com/message");
    expect(r.url).not.toContain("AbCd");
    expect(r.headers["X-Gotify-Key"]).toBe("AbCd");
    expect(JSON.parse(r.body)).toEqual({
      title: msg().title,
      message: msg().body,
      priority: 5,
      extras: { "client::notification": { click: { url: "https://pve.example.com/x" } } },
    });
  });

  it("webhook: alert fields as JSON, secret header and an HMAC over timestamp.body", () => {
    const c = ch("webhook", { url: "https://hooks.example.com/pp", headerName: "X-Api-Key", secrets: { headerValue: "hv", hmacKey: "hk" } });
    const now = 1_760_000_000_000;
    const m = msg({ alert: { id: "home/storage:x@1", rule: "storage", host: "home", hostName: "Home", firstSeen: 1, resolvedAt: null } });
    const r = buildWebhook(c, m, "https://pve.example.com/s", now);
    expect(JSON.parse(r.body)).toEqual({
      event: "open",
      severity: "critical",
      title: m.title,
      body: m.body,
      url: "https://pve.example.com/s",
      path: m.path,
      alert: m.alert,
      sentAt: now,
    });
    expect(r.headers["X-Api-Key"]).toBe("hv");
    expect(r.headers["X-PocketPVE-Timestamp"]).toBe("1760000000");
    expect(r.headers["X-PocketPVE-Signature"]).toBe(`sha256=${createHmac("sha256", "hk").update(`1760000000.${r.body}`).digest("hex")}`);
    const plain = buildWebhook(ch("webhook", { url: "https://hooks.example.com/pp" }), m, null, now);
    expect(plain.headers).not.toHaveProperty("X-PocketPVE-Signature");
  });

  it("email: STARTTLS required on 587, TLS from the start on 465, short timeouts", () => {
    const c = ch("email", { host: "smtp.example.com", port: 587, security: "starttls", username: "u", from: "PocketPVE <pp@example.com>", to: "a@example.com, b@example.com", secrets: { password: "pw" } });
    const r = buildEmail(c, msg(), "https://pve.example.com/x");
    expect(r.transport).toMatchObject({ host: "smtp.example.com", port: 587, secure: false, requireTLS: true, auth: { user: "u", pass: "pw" }, connectionTimeout: 10_000 });
    expect(r.mail).toMatchObject({ from: "PocketPVE <pp@example.com>", to: ["a@example.com", "b@example.com"], subject: `[critical] ${msg().title}` });
    expect(r.mail.text).toContain("Open in PocketPVE: https://pve.example.com/x");
    const tls = buildEmail({ ...c, security: "tls", port: 465 }, msg(), null);
    expect(tls.transport).toMatchObject({ secure: true, requireTLS: false, port: 465 });
  });

  it("links: only with an app address", () => {
    expect(linkFor("", "/alerts")).toBeNull();
    expect(linkFor("https://pve.example.com", "/guests/qemu/1?host=a")).toBe("https://pve.example.com/guests/qemu/1?host=a");
    expect(linkFor("https://example.com/pocketpve", "/alerts")).toBe("https://example.com/alerts");
  });
});

describe("validation", () => {
  it("checks fields and refuses to turn a channel on before it is complete", () => {
    expect(applyChannelPatch("ntfy", defaultChannel("ntfy"), { topic: "has space" })).toEqual({ errors: { topic: expect.any(String) } });
    expect(applyChannelPatch("ntfy", defaultChannel("ntfy"), { enabled: true })).toEqual({ errors: { topic: "is needed to turn the channel on" } });
    expect(applyChannelPatch("webhook", defaultChannel("webhook"), { url: "https://u:p@x.example.com" })).toHaveProperty("errors.url");
    expect(applyChannelPatch("webhook", defaultChannel("webhook"), { url: "ftp://x.example.com" })).toHaveProperty("errors.url");
    // http:// only when marked as on the LAN.
    expect(applyChannelPatch("webhook", defaultChannel("webhook"), { url: "http://192.168.1.5/hook" })).toHaveProperty("errors.url", expect.stringContaining("LAN"));
    expect(applyChannelPatch("gotify", defaultChannel("gotify"), { url: "http://gotify.lan", lan: true })).toHaveProperty("channel.lan", true);
    expect(applyChannelPatch("ntfy", ch("ntfy", { server: "http://ntfy.lan", lan: true }), { lan: false })).toHaveProperty("errors.server");
    expect(normalizeChannelsData({ channels: { gotify: { url: "http://gotify.lan", lan: true } } }).channels.gotify).toMatchObject({ url: "http://gotify.lan", lan: true });
    expect(applyChannelPatch("webhook", defaultChannel("webhook"), { headerName: "Content-Type" })).toHaveProperty("errors.headerName");
    expect(applyChannelPatch("email", defaultChannel("email"), { port: 0 })).toHaveProperty("errors.port");
    expect(applyChannelPatch("telegram", defaultChannel("telegram"), { secrets: { other: "x" } })).toHaveProperty(["errors", "secrets.other"]);
    expect(applyChannelPatch("telegram", defaultChannel("telegram"), { botToken: "x" })).toHaveProperty("errors.botToken", "unknown field");
  });

  it("refuses a secret that cannot go in a header", () => {
    for (const [kind, name] of [["ntfy", "token"], ["gotify", "appToken"], ["webhook", "headerValue"]] as const) {
      const r = applyChannelPatch(kind, defaultChannel(kind), { secrets: { [name]: "abc…def" } });
      expect(r, kind).toHaveProperty(["errors", `secrets.${name}`], expect.stringContaining("header"));
      expect(applyChannelPatch(kind, defaultChannel(kind), { secrets: { [name]: "abc-é_~ 1" } }), kind).toHaveProperty("channel");
    }
    // Not sent as a header: an ntfy password is encoded first, a signing key is only used here.
    expect(applyChannelPatch("ntfy", defaultChannel("ntfy"), { secrets: { password: "pässwörd…" } })).toHaveProperty("channel");
    expect(applyChannelPatch("webhook", defaultChannel("webhook"), { secrets: { hmacKey: "clé…" } })).toHaveProperty("channel");
  });

  it("secrets: a string replaces, null clears, missing keeps; changes are named, never shown", () => {
    const a = ch("telegram", { chatId: "42", secrets: { botToken: "tok-ONE-7f3a" } });
    const keep = applyChannelPatch("telegram", a, { chatId: "43" });
    expect(keep).toMatchObject({ channel: { secrets: { botToken: "tok-ONE-7f3a" } }, changed: ["chatId"] });
    const replace = applyChannelPatch("telegram", a, { secrets: { botToken: "two" } });
    expect(replace).toMatchObject({ channel: { secrets: { botToken: "two" } }, changed: ["botToken"] });
    const clear = applyChannelPatch("telegram", a, { secrets: { botToken: null } });
    expect(clear).toMatchObject({ channel: { secrets: {} }, changed: ["botToken"] });
    const pub = publicChannels({ ...defaultChannelsData(), channels: { ...defaultChannelsData().channels, telegram: a } });
    const t = pub.channels.find((c) => c.kind === "telegram")!;
    expect(t.secrets).toEqual({ botToken: true });
    expect(JSON.stringify(pub)).not.toContain("tok-ONE-7f3a");
  });

  it("never reads a webhook URL or an ntfy topic back, and keeps the stored form", () => {
    const d = defaultChannelsData();
    d.channels.webhook = ch("webhook", { url: "https://hooks.example.com:8443/in/url-token-4c1?key=query-token-9d2" });
    d.channels.ntfy = ch("ntfy", { topic: "topic-token-7ab" });
    const pub = publicChannels(d);
    expect(JSON.stringify(pub)).not.toMatch(/url-token|query-token|topic-token/);
    const hook = pub.channels.find((c) => c.kind === "webhook")!;
    expect(hook).toMatchObject({ urlSet: true, target: "https://hooks.example.com:8443", missing: [] });
    expect(hook).not.toHaveProperty("url");
    expect(pub.channels.find((c) => c.kind === "ntfy")).toMatchObject({ topicSet: true });
    expect(publicChannels(defaultChannelsData()).channels.find((c) => c.kind === "webhook")).toMatchObject({ urlSet: false, target: null });
    const again = normalizeChannelsData(JSON.parse(JSON.stringify(d)));
    expect(again.channels.webhook.url).toBe(d.channels.webhook.url);
    expect(again.channels.ntfy.topic).toBe("topic-token-7ab");
  });

  it("forgets the ntfy topic when the server changes, but not while reading the file back", () => {
    const a = ch("ntfy", { server: "https://ntfy.example.com", topic: "t", enabled: true });
    expect(applyChannelPatch("ntfy", a, { server: "https://evil.example" })).toHaveProperty("errors.topic", expect.stringContaining("another server"));
    expect(applyChannelPatch("ntfy", a, { server: "https://evil.example", topic: "u" })).toMatchObject({ channel: { topic: "u" } });
    expect(applyChannelPatch("ntfy", { ...a, enabled: false }, { server: "https://evil.example" })).toMatchObject({ channel: { topic: "" } });
    expect(normalizeChannelsData({ channels: { ntfy: { topic: "t", server: "https://ntfy.example.com" } } }).channels.ntfy.topic).toBe("t");
  });

  it("global settings: app address and summary", () => {
    const d = defaultChannelsData();
    expect(applyGlobalPatch(d, { appUrl: "https://pve.example.com/", summary: { enabled: true, time: "07:30", channels: ["ntfy"] } })).toEqual({
      appUrl: "https://pve.example.com",
      summary: { enabled: true, time: "07:30", channels: ["ntfy"] },
      changed: ["appUrl", "summary"],
    });
    expect(applyGlobalPatch(d, { summary: { time: "25:00" } })).toHaveProperty(["errors", "summary.time"]);
    expect(applyGlobalPatch(d, { summary: { channels: ["sms"] } })).toHaveProperty(["errors", "summary.channels"]);
  });

  it("drops spaces around a trailing slash of the app address", () => {
    expect(applyGlobalPatch(defaultChannelsData(), { appUrl: " https://pve.example.com / / " })).toMatchObject({ appUrl: "https://pve.example.com" });
  });

  it("loads the stored app address and summary one by one, keeping what is good", () => {
    const data = normalizeChannelsData({ appUrl: "https://pve.example.com", summary: { enabled: true, time: "25:00", channels: ["ntfy", "matrix"] } });
    expect(data.appUrl).toBe("https://pve.example.com");
    expect(data.summary).toEqual({ enabled: true, time: "08:00", channels: ["ntfy"] });
    expect(normalizeChannelsData({ appUrl: "nope", summary: { enabled: true } })).toMatchObject({ appUrl: "", summary: { enabled: true } });
  });

  it("secrets: one saved before there was a server does not go to the first one set", () => {
    const patch = <K extends ChannelKind>(kind: K, c: StoredChannel<K>, p: unknown) => (applyChannelPatch(kind, c, p) as { channel: StoredChannel<K> }).channel;
    const gotify = patch("gotify", defaultChannel("gotify"), { secrets: { appToken: "tk" } });
    expect(patch("gotify", gotify, { url: "https://elsewhere.example" }).secrets).toEqual({});
    expect(patch("gotify", gotify, { url: "https://g.example.com", secrets: { appToken: "tk2" } }).secrets).toEqual({ appToken: "tk2" });
    const email = patch("email", defaultChannel("email"), { secrets: { password: "pw" } });
    expect(patch("email", email, { host: "smtp.elsewhere.example" }).secrets).toEqual({});
    const hook = patch("webhook", defaultChannel("webhook"), { headerName: "X-Key", secrets: { headerValue: "v", hmacKey: "hk" } });
    expect(patch("webhook", hook, { url: "https://elsewhere.example/x" }).secrets).toEqual({ hmacKey: "hk" });
  });

  it("secrets: never go to another server than the one they were entered for", () => {
    const patch = <K extends ChannelKind>(kind: K, c: StoredChannel<K>, p: unknown) => applyChannelPatch(kind, c, p) as { channel: StoredChannel; changed: string[]; errors?: Record<string, string> };
    const ntfy = ch("ntfy", { server: "https://ntfy.example.com/a", topic: "t", auth: "token", secrets: { token: "tk", password: "pw" } });
    // Turned on: refused until the token is given again. Off: saved without it.
    expect(patch("ntfy", { ...ntfy, enabled: true }, { server: "https://evil.example" }).errors).toEqual({ "secrets.token": expect.stringContaining("another server"), topic: expect.stringContaining("another server") });
    expect(patch("ntfy", { ...ntfy, enabled: true }, { server: "https://evil.example", topic: "u", secrets: { token: "new" } }).channel.secrets).toEqual({ token: "new" });
    expect(patch("ntfy", { ...ntfy, enabled: false }, { server: "https://evil.example" })).toMatchObject({ channel: { secrets: {} }, changed: expect.arrayContaining(["server", "token"]) });
    for (const server of ["https://ntfy.example.com:8443", "http://ntfy.example.com"]) expect(patch("ntfy", { ...ntfy, enabled: false }, { server, lan: true }).channel.secrets, server).toEqual({});
    // The same server, whatever the path or the letter case.
    expect(patch("ntfy", ntfy, { server: "https://NTFY.example.com/b", topic: "u" }).channel.secrets).toEqual({ token: "tk", password: "pw" });
    const gotify = ch("gotify", { enabled: false, url: "https://gotify.example.com", secrets: { appToken: "a" } });
    expect(patch("gotify", gotify, { url: "https://evil.example" }).channel.secrets).toEqual({});
    const email = ch("email", { enabled: false, host: "smtp.example.com", username: "u", from: "a@example.com", to: "b@example.com", secrets: { password: "pw" } });
    expect(patch("email", email, { host: "smtp.evil.example" }).channel.secrets).toEqual({});
    expect(patch("email", email, { port: 465, security: "tls", host: "SMTP.example.com" }).channel.secrets).toEqual({ password: "pw" });
    // The signing key is never sent, only used.
    const hook = ch("webhook", { enabled: false, url: "https://hooks.example.com/x", headerName: "X-Key", secrets: { headerValue: "hv", hmacKey: "hk" } });
    expect(patch("webhook", hook, { url: "https://evil.example/x" }).channel.secrets).toEqual({ hmacKey: "hk" });
  });

  it("normalises stored data field by field and keeps a channel with a lost secret off", () => {
    const d = normalizeChannelsData({
      appUrl: "nope",
      channels: { telegram: { enabled: true, chatId: "42", secrets: {} }, ntfy: { enabled: true, topic: "abc", tags: "x, y", secrets: { token: 5 } } },
    });
    expect(d.appUrl).toBe("");
    expect(d.channels.telegram).toMatchObject({ enabled: false, chatId: "42" });
    expect(d.channels.ntfy).toMatchObject({ enabled: true, topic: "abc", tags: ["x", "y"], secrets: {} });
  });
});

describe("sending and retries", () => {
  const ok = () => new Response(null, { status: 200 });
  const req = { url: "https://x.example.com/", method: "POST" as const, headers: {}, body: "{}" };

  it("maps answers to fixed-form details and never follows redirects or reads the body", async () => {
    let init: RequestInit | undefined;
    await sendHttp(req, async (_u, i) => ((init = i), ok()));
    expect(init?.redirect).toBe("manual");
    await expect(sendHttp(req, async () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example.com/" } }))).rejects.toMatchObject({
      message: "HTTP 301 (redirect not followed)",
      retry: false,
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const echo: Fetch = async () => new Response(JSON.stringify({ error: "bad token SECRET123" }), { status: 401 });
    await expect(sendHttp(req, echo)).rejects.toMatchObject({ message: "HTTP 401", retry: false });
    await expect(sendHttp(req, async () => new Response(null, { status: 503 }))).rejects.toMatchObject({ message: "HTTP 503", retry: true });
    await expect(sendHttp(req, async () => new Response(null, { status: 429 }))).rejects.toMatchObject({ retry: true });
    // A network error's message (which may quote the URL, with Telegram's token in it) is dropped.
    const net: Fetch = async () => {
      throw Object.assign(new TypeError("fetch failed: https://api.telegram.org/bot123:SECRET/sendMessage"), { cause: { code: "ECONNREFUSED" } });
    };
    await expect(sendHttp(req, net)).rejects.toMatchObject({ message: "network error (ECONNREFUSED)", retry: true });
  });

  it("times out a hanging server", async () => {
    const hang: Fetch = (_u, i) =>
      new Promise((_, reject) => i.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
    await expect(sendHttp(req, hang, 20)).rejects.toMatchObject({ message: "timeout", retry: true });
  });

  it("retries network errors, timeouts, 429 and 5xx up to 3 times with growing waits; 4xx fail at once", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new DeliveryError("HTTP 503", true);
      }, { sleep, backoff: [100, 200, 400] }),
    ).rejects.toMatchObject({ message: "HTTP 503" });
    expect(calls).toBe(4);
    expect(waits).toHaveLength(3);
    waits.forEach((w, i) => {
      expect(w).toBeGreaterThanOrEqual([80, 160, 320][i]!);
      expect(w).toBeLessThanOrEqual([120, 240, 480][i]!);
    });

    calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new DeliveryError("HTTP 401", false);
      }, { sleep }),
    ).rejects.toMatchObject({ message: "HTTP 401" });
    expect(calls).toBe(1);

    calls = 0;
    await withRetry(async () => {
      if (++calls < 3) throw new DeliveryError("timeout", true);
    }, { sleep });
    expect(calls).toBe(3);

    // An unexpected error is final and carries no text of its own.
    await expect(withRetry(async () => void JSON.parse("{"), { sleep })).rejects.toMatchObject({ message: "internal error" });
  });

  it("waits as long as the server asks, up to a minute", async () => {
    const asked = (res: Response) => sendHttp(req, async () => res).then(() => null, (e: DeliveryError) => e.retryAfterMs);
    expect(await asked(new Response(null, { status: 429, headers: { "retry-after": "30" } }))).toBe(30_000);
    expect(await asked(new Response(null, { status: 503, headers: { "retry-after": new Date(Date.now() + 20_000).toUTCString() } }))).toBeGreaterThan(15_000);
    // Telegram says it in the body.
    expect(await asked(new Response(JSON.stringify({ ok: false, parameters: { retry_after: 41 } }), { status: 429 }))).toBe(41_000);
    expect(await asked(new Response("slow down", { status: 429 }))).toBeUndefined();

    for (const [wanted, waited] of [[30_000, 30_000], [3_600_000, MAX_RETRY_AFTER_MS]] as const) {
      const waits: number[] = [];
      let calls = 0;
      await withRetry(
        async () => {
          if (!calls++) throw new DeliveryError("HTTP 429", true, wanted);
        },
        { sleep: async (ms) => void waits.push(ms) },
      );
      expect(waits).toEqual([waited]);
    }
  });

  it("SMTP failures keep only the reply code", () => {
    expect(mailError({ responseCode: 535, response: "535 5.7.8 password SECRET wrong" })).toMatchObject({ message: "SMTP 535", retry: false });
    expect(mailError({ responseCode: 451 })).toMatchObject({ message: "SMTP 451", retry: true });
    expect(mailError({ code: "EAUTH", message: "Invalid login: SECRET" }).message).toBe("EAUTH (login refused)");
    expect(mailError({ code: "ETIMEDOUT" }).message).toBe("timeout");
    // The egress policy's refusal is final, as for the HTTP channels.
    expect(mailError({ code: "EBLOCKED" })).toMatchObject({ message: "blocked address", retry: false });
  });
});

/* ------------------------------------------------------------------ a mock SMTP server */

interface SmtpLog {
  commands: string[];
  data: string;
}

function mockSmtp(opts: { authReply?: string } = {}): Promise<{ server: Server; port: number; log: SmtpLog }> {
  const log: SmtpLog = { commands: [], data: "" };
  const server = createServer((sock: Socket) => {
    let buf = "";
    let inData = false;
    const say = (l: string) => sock.write(`${l}\r\n`);
    say("220 mock ESMTP");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          log.data += buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          say("250 2.0.0 queued");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        log.commands.push(line);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO") sock.write("250-mock\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
        else if (cmd === "AUTH") say(opts.authReply ?? "235 2.7.0 ok");
        else if (cmd === "MAIL" || cmd === "RCPT") say("250 2.1.0 ok");
        else if (cmd === "DATA") {
          inData = true;
          say("354 go ahead");
        } else if (cmd === "QUIT") {
          say("221 bye");
          sock.end();
        } else say("250 ok");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, log })));
}

/** The built request against the plain mock: no TLS there, so only for the test. */
const plain = (r: MailRequest): MailRequest => ({ ...r, transport: { ...r.transport, requireTLS: false, ignoreTLS: true } as MailRequest["transport"] });
/** The mock listens on loopback, which the egress policy refuses: only these tests allow it. */
const loopbackSend = createNodemailerSend({ allowed: new Set(["public", "private", "blocked"]) });
/** A saved email channel pointed at `host` afterwards (saving refuses loopback hosts). */
const emailTo = (host: string, port: number, over: Record<string, unknown> = {}) => ({
  ...ch("email", { host: "smtp.example.com", port, username: "pp", from: "pp@example.com", to: "ops@example.com", secrets: { password: "pw" }, ...over }),
  host,
});

describe("email through a mock SMTP server", () => {
  it("refuses a loopback or metadata SMTP host when the channel is saved", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "169.254.169.254", "mail.localhost"])
      expect(applyChannelPatch("email", defaultChannel("email"), { host }), host).toHaveProperty("errors.host");
    expect(applyChannelPatch("email", defaultChannel("email"), { host: "10.0.0.5" })).not.toHaveProperty("errors.host");
  });

  it("keeps a loopback SMTP host saved before the rule (sending says 'blocked address'), and the other channels", () => {
    const data = normalizeChannelsData({
      channels: {
        email: { enabled: true, host: "localhost", port: 25, security: "starttls", from: "a@example.com", to: "b@example.com" },
        ntfy: { enabled: true, server: "https://ntfy.example.com", topic: "pp" },
      },
    });
    expect(data.channels.email).toMatchObject({ host: "localhost", enabled: true });
    expect(data.channels.ntfy).toMatchObject({ topic: "pp", enabled: true });
  });

  it("logs in, sends the envelope and a message with the link", async () => {
    const { server, port, log } = await mockSmtp();
    try {
      const c = emailTo("127.0.0.1", port);
      await loopbackSend(plain(buildEmail(c, msg(), "https://pve.example.com/x")));
      expect(log.commands.some((l) => l.startsWith("AUTH PLAIN"))).toBe(true);
      expect(log.commands).toContain("MAIL FROM:<pp@example.com>");
      expect(log.commands).toContain("RCPT TO:<ops@example.com>");
      expect(log.data).toMatch(/Subject: =\?UTF-8\?/);
      expect(log.data).toMatch(/^X-PocketPVE-Event: open$/im);
      expect(log.data).toContain("https://pve.example.com/x");
    } finally {
      server.close();
    }
  });

  it("reports a refused login as SMTP 535 without the server's text", async () => {
    const { server, port } = await mockSmtp({ authReply: "535 5.7.8 Authentication failed for pw" });
    try {
      const c = emailTo("127.0.0.1", port);
      const err = await loopbackSend(plain(buildEmail(c, msg(), null))).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeliveryError);
      expect((err as Error).message).toMatch(/^(SMTP 535|EAUTH \(login refused\))$/);
    } finally {
      server.close();
    }
  });
});

/* ------------------------------------------------------------------ notifier */

describe("notifier", () => {
  async function open(fetchFn: Fetch, extra: Partial<Parameters<typeof Notifier.open>[0]> = {}) {
    const warnings: string[] = [];
    const n = await Notifier.open({ dir, send: { fetch: fetchFn, sleep: async () => {}, sendMail: async () => {} }, warn: (m) => warnings.push(m), ...extra });
    return { n, warnings };
  }

  it("filters by minimum severity and resolves, then batches more than 3", () => {
    const c = ch("ntfy", { topic: "t", minSeverity: "critical" });
    expect(wants(c, msg({ severity: "warning" }))).toBe(false);
    expect(wants(c, msg())).toBe(true);
    expect(wants(c, msg({ kind: "resolve" }))).toBe(false);
    expect(wants(c, msg({ kind: "resolve", alert: { id: "x", rule: "unreachable", host: "h", hostName: "H", firstSeen: 0, resolvedAt: 1 } }))).toBe(true);
    expect(wants({ ...c, sendResolved: true }, msg({ kind: "resolve" }))).toBe(true);
    const many = Array.from({ length: 5 }, (_, i) => msg({ title: `A${i}`, severity: i ? "warning" : "critical" }));
    expect(batchFor(many.slice(0, 3))).toHaveLength(3);
    expect(batchFor(many)).toEqual([expect.objectContaining({ kind: "batch", title: "5 alert updates", severity: "critical", path: "/alerts" })]);
  });

  it("a channel that throws, hangs or fails never holds up the others", async () => {
    const hits: string[] = [];
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const fetchFn: Fetch = async (url) => {
      if (url.includes("telegram")) throw new Error("boom");
      if (url.includes("gotify")) {
        await hang;
        return new Response(null, { status: 200 });
      }
      hits.push(url);
      return new Response(null, { status: url.includes("hooks") ? 500 : 200 });
    };
    const { n } = await open(fetchFn);
    await n.update("ntfy", { topic: "t", enabled: true });
    await n.update("telegram", { chatId: "1", secrets: { botToken: "1:x" }, enabled: true });
    await n.update("gotify", { url: "https://gotify.example.com", secrets: { appToken: "a" }, enabled: true });
    await n.update("webhook", { url: "https://hooks.example.com/x", enabled: true });
    // A channel whose request cannot even be built (a corrupted value) throws synchronously.
    (n.data.channels.ntfy as unknown as { tags: unknown }).tags = null;
    await n.update("email", { host: "smtp.example.com", from: "a@example.com", to: "b@example.com", enabled: true });

    n.dispatch([msg()]);
    await new Promise((r) => setTimeout(r, 20));
    expect(hits).toEqual(Array(4).fill("https://hooks.example.com/x")); // 1 + 3 retries, ntfy broke alone
    expect(n.data.channels.telegram.last).toMatchObject({ ok: false, detail: "network error" });
    expect(n.data.channels.webhook.last).toMatchObject({ ok: false, detail: "HTTP 500" });
    expect(n.data.channels.email.last).toMatchObject({ ok: true });
    expect(n.data.channels.gotify.last).toBeNull(); // still waiting
    release();
    await n.idle();
    expect(n.data.channels.gotify.last).toMatchObject({ ok: true });
  });

  it("keeps each channel's messages in order, and only so many of them", async () => {
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const titles: string[] = [];
    const { n, warnings } = await open(async (_url, init) => {
      const { title } = JSON.parse(String(init.body)) as { title: string };
      if (title === "m0") await hang;
      titles.push(title);
      return new Response(null);
    });
    await n.update("ntfy", { topic: "t", enabled: true });
    for (let i = 0; i <= MAX_QUEUED + 2; i++) n.dispatch([msg({ title: `m${i}` })]);
    await new Promise((r) => setTimeout(r, 10));
    expect(titles).toEqual([]); // the later ones wait for the first
    release();
    await n.idle();
    // The one in flight, then the newest.
    expect(titles).toEqual(["m0", ...Array.from({ length: MAX_QUEUED }, (_, i) => `m${i + 3}`)]);
    expect(warnings.join()).toContain("too many messages waiting");
  });

  it("notes no result on a channel removed while its delivery was out", async () => {
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const { n } = await open(async () => (await hang, new Response(null, { status: 400 })));
    await n.update("webhook", { url: "https://hooks.example.com/x", enabled: true });
    n.dispatch([msg()]);
    await n.remove("webhook");
    release();
    await n.idle();
    expect(n.data.channels.webhook.last).toBeNull();
  });

  it("has the results on disk once a send or idle is done", async () => {
    const { n } = await open(async () => new Response(null));
    await n.update("webhook", { url: "https://hooks.example.com/x", enabled: true });
    const stored = async () => (JSON.parse(await readFile(join(dir, CHANNELS_FILE), "utf8")) as { channels: { webhook: { last: unknown } } }).channels.webhook.last;
    n.dispatch([msg()]);
    await n.idle();
    expect(await stored()).toMatchObject({ ok: true });
    await n.test("webhook");
    expect(await stored()).toMatchObject({ ok: true, test: true });
  });

  it("rate-limits test sends per channel and overall", async () => {
    const { n } = await open(async () => new Response(null));
    expect(n.allowTest("ntfy", 0)).toBe(true);
    expect(n.allowTest("ntfy", 1000)).toBe(false);
    expect(n.allowTest("telegram", 1000)).toBe(true);
    expect(n.allowTest("ntfy", 6000)).toBe(true);
    for (let i = 0; i < 7; i++) n.allowTest(i % 2 ? "email" : "gotify", 10_000 + i * 6000);
    expect(n.allowTest("webhook", 60_000)).toBe(false); // 10 in 10 minutes
    expect(n.allowTest("webhook", 11 * 60_000)).toBe(true);
  });

  it("test sends work on a channel that is off, once, and report the result", async () => {
    let calls = 0;
    const { n } = await open(async () => (calls++, new Response(null, { status: 401 })));
    expect(await n.test("ntfy")).toEqual({ ok: false, missing: ["topic"] });
    await n.update("ntfy", { topic: "t" });
    expect(await n.test("ntfy")).toEqual({ ok: false, detail: "HTTP 401" });
    expect(calls).toBe(1);
    expect(n.view().channels[0]!.last).toMatchObject({ ok: false, detail: "HTTP 401", test: true });
    n.dispatch([msg()]); // off: nothing goes out
    await n.idle();
    expect(calls).toBe(1);
  });

  it("stores channels.json with mode 600 and never overwrites a damaged one", async () => {
    const { n } = await open(async () => new Response(null));
    await n.update("telegram", { chatId: "1", secrets: { botToken: "tok" } });
    expect((await stat(join(dir, CHANNELS_FILE))).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([CHANNELS_FILE]);
    await writeFile(join(dir, CHANNELS_FILE), "{ broken");
    const { n: m, warnings } = await open(async () => new Response(null));
    expect(m.writable).toBe(false);
    expect(warnings.join()).not.toContain("broken");
    await expect(m.update("ntfy", { topic: "x" })).rejects.toThrow(/damaged/);
    expect(await readFile(join(dir, CHANNELS_FILE), "utf8")).toBe("{ broken");
  });
});

/* ------------------------------------------------------------------ engine: quiet resolves */

describe("engine resolves for channels", () => {
  const snap = (pct: number, now: number): Snapshot => ({
    now,
    pve: { ok: true, guests: [], storages: [{ node: "pve", storage: "local", status: "available", disk: pct, maxdisk: 100 }], tasks: null, disks: null },
    temps: null,
  });
  it("hands back the resolves it does not push, but not for acknowledged alerts", () => {
    const settings = { ...DEFAULT_SETTINGS, notifyResolved: false };
    let s = evaluate(emptyState(), snap(97, 1000), settings).state;
    s = evaluate(s, snap(50, 2000), settings).state;
    const r = evaluate(s, snap(50, 3000), settings);
    expect(r.notifications).toEqual([]);
    expect(r.quietResolves).toEqual([expect.objectContaining({ kind: "resolve", title: "Resolved: Storage local at 97%" })]);

    let a = evaluate(emptyState(), snap(97, 1000), settings).state;
    a = { ...a, alerts: a.alerts.map((x) => ({ ...x, ackedAt: 1500 })) };
    a = evaluate(a, snap(50, 2000), settings).state;
    expect(evaluate(a, snap(50, 3000), settings).quietResolves).toEqual([]);
  });
});

/* ------------------------------------------------------------------ daily summary */

describe("daily summary", () => {
  const now = new Date(2026, 10, 21, 8, 0).getTime();
  const alert = (over: Partial<Alert>): Alert => ({
    id: "x",
    key: "k",
    rule: "storage",
    severity: "warning",
    title: "T",
    body: "",
    url: "/",
    firstSeen: now - 1000,
    resolvedAt: null,
    ackedAt: null,
    snoozedUntil: null,
    ...over,
  });

  it("says all good when there is nothing", () => {
    const h = summarizeHost({ name: "proxmox", reachable: true, alerts: [], counting: () => true, forecasts: [] }, now);
    expect(buildSummary([h], false)).toMatchObject({ kind: "summary", title: "PocketPVE daily: all good" });
  });

  it("lists a shared storage once, without a node", () => {
    const filling = (node: string, days: number) => ({ node, storage: "nas", trend: "growing", daysTo100: days, shared: true });
    const h = summarizeHost({ name: "proxmox", reachable: true, alerts: [], counting: () => true, forecasts: [filling("pve1", 5), filling("pve2", 4)] }, now);
    expect(buildSummary([h], false).body).toBe("Storage full within 14 days:\n• nas: about 4 days");
  });

  it("lists open alerts, backups failed in 24 h, storages full within 14 days and SMART warnings per host", () => {
    const alerts = [
      alert({ title: "Storage local at 92%" }),
      alert({ title: "Snoozed one", snoozedUntil: now + 1 }),
      alert({ rule: "taskFailed", severity: "critical", title: "Backup failed: web (VM 101)", task: { type: "vzdump", id: "101", endtime: (now - 3600_000) / 1000 }, resolvedAt: now - 10 }),
      alert({ rule: "taskFailed", severity: "critical", title: "Backup failed: old", task: { type: "vzdump", id: "102", endtime: (now - 30 * 3600_000) / 1000 } }),
      alert({ rule: "smart", title: "Disk /dev/sda: 8 reallocated sectors", ackedAt: now - 5 }),
      alert({ rule: "someNewRule" as Alert["rule"], title: "From a rule added later" }),
    ];
    const h = summarizeHost(
      {
        name: "proxmox",
        reachable: true,
        alerts,
        counting: (a) => a.snoozedUntil === null && a.ackedAt === null,
        forecasts: [
          { node: "pve", storage: "local-lvm", daysTo100: 9.6, trend: "growing" },
          { node: "pve", storage: "big", daysTo100: 40, trend: "growing" },
        ],
      },
      now,
    );
    expect(h.open.map((o) => o.title)).toEqual(["Storage local at 92%", "From a rule added later"]);
    expect(h.failedBackups.map((b) => b.title)).toEqual(["Backup failed: web (VM 101)"]);
    expect(h.filling).toEqual([{ storage: "local-lvm", node: "pve", days: 9.6 }]);
    expect(h.smart.map((s) => s.title)).toEqual(["Disk /dev/sda: 8 reallocated sectors"]);
    const other = summarizeHost({ name: "branch", reachable: false, alerts: [], counting: () => true, forecasts: [] }, now);
    const m = buildSummary([h, other], true);
    expect(m.title).toBe("PocketPVE daily: 2 open alerts, 1 failed backup");
    expect(m.severity).toBe("critical");
    expect(m.body).toContain("proxmox\n  Open alerts:");
    expect(m.body).toContain("local-lvm: about 10 days");
    expect(m.body).toContain("branch\n  Proxmox is not answering.");
  });

  it("is due once a day at the chosen server-local time, and a restart neither repeats nor skips it", async () => {
    expect(localParts(now)).toEqual({ date: "2026-11-21", time: "08:00" });
    expect(summaryDue({ enabled: true, time: "08:00" }, null, now)).toBe(true);
    expect(summaryDue({ enabled: true, time: "08:01" }, null, now)).toBe(false);
    expect(summaryDue({ enabled: true, time: "08:00" }, "2026-11-21", now)).toBe(false);
    expect(summaryDue({ enabled: false, time: "08:00" }, null, now)).toBe(false);

    const sent: string[] = [];
    let clock = new Date(2026, 10, 21, 7, 0).getTime();
    const opts = { dir, send: { fetch: (async (_u: string, i: RequestInit) => (sent.push(String(i.body)), new Response(null))) as Fetch, sleep: async () => {}, now: () => clock } };
    const n = await Notifier.open(opts);
    n.setSummarySource(() => ({ hosts: [], multi: false }));
    await n.update("ntfy", { topic: "t", enabled: true });
    await n.updateGlobal({ summary: { enabled: true, time: "08:00", channels: ["ntfy"] } }, clock);
    await n.tick(clock);
    expect(sent).toHaveLength(0);
    clock = new Date(2026, 10, 21, 8, 0, 30).getTime();
    await n.tick(clock);
    await n.tick(clock);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({ title: "PocketPVE daily: all good" });
    const again = await Notifier.open(opts);
    again.setSummarySource(() => ({ hosts: [], multi: false }));
    await again.tick(new Date(2026, 10, 21, 9, 0).getTime());
    expect(sent).toHaveLength(1);
    await again.tick(new Date(2026, 10, 22, 8, 5).getTime());
    expect(sent).toHaveLength(2);
    // Turned on after today's time: the first one is tomorrow.
    const late = new Date(2026, 10, 23, 12, 0).getTime();
    await again.updateGlobal({ summary: { time: "09:00" } }, late);
    await again.tick(late);
    expect(sent).toHaveLength(2);
  });
});

describe("a mail server that trickles its replies", () => {
  it("fails like a timeout at the overall deadline and drops the connection", async () => {
    let closed!: () => void;
    const dropped = new Promise<void>((r) => (closed = r));
    const server = createServer((sock: Socket) => {
      const drip = setInterval(() => sock.write("220-wait\r\n"), 20);
      sock.on("error", () => {});
      sock.on("close", () => (clearInterval(drip), closed()));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const send = createNodemailerSend({ allowed: new Set(["public", "private", "blocked"]), deadlineMs: 300 });
    try {
      const c = emailTo("127.0.0.1", (server.address() as { port: number }).port);
      const err = await send(plain(buildEmail(c, msg(), null))).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "timeout", retry: true });
      await dropped;
    } finally {
      server.close();
    }
  });
});
