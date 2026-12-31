/**
 * Building and sending one message on one channel. Request building is pure (tested per
 * channel); sending adds a timeout, retries with backoff for errors that may pass (network,
 * timeout, 429, 5xx) and turns every failure into a short, fixed-form detail (`HTTP 401`,
 * `timeout`, `SMTP 535`) that never carries a server's text, a URL or a secret.
 */
import { createHmac } from "node:crypto";
import type { RuleId, Severity } from "../types.ts";
import type { ChannelKind, EmailFields, FieldsOf, StoredChannel } from "./config.ts";
import { emailList } from "./config.ts";
import { BlockedAddressError, checkHostEgress, guardedConnect, SMTP_ALLOWED, type AddressClass, type EgressPolicy, guardedFetch } from "./egress.ts";

export type MessageKind = "open" | "escalate" | "resolve" | "remind" | "test" | "summary" | "batch" | "quiet";

/** One thing to tell. `path` is in the app (`/guests/qemu/106?host=home`); `link` is it made absolute with the app address. */
export interface Message {
  kind: MessageKind;
  severity: Severity;
  title: string;
  body: string;
  path: string;
  alert?: { id: string; rule: RuleId; host: string; hostName: string; firstSeen: number; resolvedAt: number | null };
}

export const TIMEOUT_MS = 10_000;
/** Retries after the first attempt, so at most 1 + 3 sends. */
export const MAX_RETRIES = 3;
export const BACKOFF_MS = [2_000, 6_000, 15_000];
/** A server that asks for a longer wait ("Retry-After") is asked again after this long. */
export const MAX_RETRY_AFTER_MS = 60_000;
export const USER_AGENT = "PocketPVE";

export function linkFor(appUrl: string, path: string): string | null {
  if (!appUrl) return null;
  try {
    return new URL(path, `${appUrl}/`).href;
  } catch {
    return null;
  }
}

export interface HttpRequest {
  url: string;
  /** The owner marked the target as on the LAN: http:// to a private address is allowed. */
  lan?: boolean;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

/** What the channels send. */
export type PostRequest = HttpRequest & { method: "POST"; body: string };

const NTFY_PRIORITY: Record<MessageKind, number> = { open: 4, escalate: 5, remind: 4, resolve: 2, test: 3, summary: 3, batch: 4, quiet: 3 };
const priorityOf = (m: Message, table: Record<MessageKind, number>) =>
  m.kind === "open" || m.kind === "remind" || m.kind === "batch" ? (m.severity === "critical" ? table.escalate : table.open) : table[m.kind];

function emojiTag(m: Message): string {
  if (m.kind === "resolve") return "white_check_mark";
  if (m.kind === "test") return "bell";
  if (m.kind === "summary" || m.kind === "quiet") return m.severity === "critical" ? "rotating_light" : "clipboard";
  return m.severity === "critical" ? "rotating_light" : "warning";
}

/** ntfy: JSON published to the server root (topic in the body), so titles with "…" or "·" need no header encoding. */
export function buildNtfy(cfg: StoredChannel<"ntfy">, m: Message, link: string | null): PostRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": USER_AGENT };
  if (cfg.auth === "token" && cfg.secrets.token) headers.Authorization = `Bearer ${cfg.secrets.token}`;
  if (cfg.auth === "basic" && cfg.secrets.password !== undefined)
    headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.secrets.password}`).toString("base64")}`;
  const body: Record<string, unknown> = {
    topic: cfg.topic,
    title: m.title,
    message: m.body || m.title,
    priority: priorityOf(m, NTFY_PRIORITY),
    tags: [emojiTag(m), ...cfg.tags],
  };
  if (link) body.click = link;
  return { url: `${cfg.server.replace(/\/+$/, "")}/`, lan: cfg.lan, method: "POST", headers, body: JSON.stringify(body) };
}

const TELEGRAM_ICON: Record<string, string> = { critical: "\u{1F6A8}", warning: "⚠️", resolve: "✅", test: "\u{1F514}", summary: "\u{1F4CB}" };

/** Telegram: plain text (no parse_mode), so nothing in a title needs escaping. */
export function buildTelegram(cfg: StoredChannel<"telegram">, m: Message, link: string | null): PostRequest {
  const icon = m.kind === "resolve" || m.kind === "test" ? TELEGRAM_ICON[m.kind] : m.kind === "summary" || m.kind === "quiet" ? TELEGRAM_ICON.summary : TELEGRAM_ICON[m.severity];
  const text = [`${icon} ${m.title}`, m.body, link].filter(Boolean).join("\n\n").slice(0, 4000);
  return {
    url: `https://api.telegram.org/bot${cfg.secrets.botToken ?? ""}/sendMessage`,
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
  };
}

const GOTIFY_PRIORITY: Record<MessageKind, number> = { open: 5, escalate: 8, remind: 5, resolve: 2, test: 4, summary: 4, batch: 5, quiet: 4 };

/** Gotify: the app token in `X-Gotify-Key` (never `?token=`, which ends up in logs). */
export function buildGotify(cfg: StoredChannel<"gotify">, m: Message, link: string | null): PostRequest {
  const body: Record<string, unknown> = { title: m.title, message: m.body || m.title, priority: priorityOf(m, GOTIFY_PRIORITY) };
  if (link) body.extras = { "client::notification": { click: { url: link } } };
  return {
    url: `${cfg.url.replace(/\/+$/, "")}/message`,
    lan: cfg.lan,
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT, "X-Gotify-Key": cfg.secrets.appToken ?? "" },
    body: JSON.stringify(body),
  };
}

/** The webhook's JSON body: alert fields only. */
export function webhookPayload(m: Message, link: string | null, now: number) {
  return {
    event: m.kind,
    severity: m.severity,
    title: m.title,
    body: m.body,
    url: link,
    path: m.path,
    alert: m.alert ?? null,
    sentAt: now,
  };
}

/** HMAC-SHA256 over `<timestamp>.<body>`, hex: what `X-PocketPVE-Signature: sha256=<hex>` carries. */
export const signWebhook = (key: string, timestamp: string, body: string) => createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex");

export function buildWebhook(cfg: StoredChannel<"webhook">, m: Message, link: string | null, now: number): PostRequest {
  const body = JSON.stringify(webhookPayload(m, link, now));
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": USER_AGENT, "X-PocketPVE-Event": m.kind };
  if (cfg.headerName && cfg.secrets.headerValue) headers[cfg.headerName] = cfg.secrets.headerValue;
  if (cfg.secrets.hmacKey) {
    const ts = String(Math.floor(now / 1000));
    headers["X-PocketPVE-Timestamp"] = ts;
    headers["X-PocketPVE-Signature"] = `sha256=${signWebhook(cfg.secrets.hmacKey, ts, body)}`;
  }
  return { url: cfg.url, lan: cfg.lan, method: "POST", headers, body };
}

/* ------------------------------------------------------------------ email */

export interface MailRequest {
  transport: {
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    auth?: { user: string; pass: string };
    connectionTimeout: number;
    greetingTimeout: number;
    socketTimeout: number;
    dnsTimeout: number;
    tls: { minVersion: "TLSv1.2"; servername?: string };
  };
  mail: { from: string; to: string[]; subject: string; text: string; headers: Record<string, string> };
}

export function buildEmail(cfg: StoredChannel<"email"> & EmailFields, m: Message, link: string | null): MailRequest {
  const transport: MailRequest["transport"] = {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.security === "tls",
    // STARTTLS is required, never optional: a password must not go out in clear.
    requireTLS: cfg.security === "starttls",
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS * 2,
    dnsTimeout: TIMEOUT_MS,
    tls: { minVersion: "TLSv1.2" },
  };
  if (cfg.username) transport.auth = { user: cfg.username, pass: cfg.secrets.password ?? "" };
  const text = [m.body, link ? `Open in PocketPVE: ${link}` : "", "-- \nSent by PocketPVE. Change this in Settings > Notifications."].filter(Boolean).join("\n\n");
  const prefix = m.kind === "resolve" || m.kind === "test" || m.kind === "summary" || m.kind === "quiet" ? "" : m.severity === "critical" ? "[critical] " : "[warning] ";
  return {
    transport,
    mail: {
      from: cfg.from,
      to: emailList(cfg.to),
      subject: `${prefix}${m.title}`.slice(0, 200),
      text,
      headers: { "X-PocketPVE-Event": m.kind },
    },
  };
}

/* ------------------------------------------------------------------ sending */

/** A failed attempt: `retry` when another attempt might pass. `detail` is fixed-form, never a server's text. */
export class DeliveryError extends Error {
  readonly retry: boolean;
  /** How long the server asked to be left alone. */
  readonly retryAfterMs: number | undefined;
  constructor(detail: string, retry: boolean, retryAfterMs?: number) {
    super(detail);
    this.retry = retry;
    this.retryAfterMs = retryAfterMs;
  }
}

export type Fetch = (url: string, init: RequestInit, policy?: EgressPolicy) => Promise<Response>;
export type SendMail = (req: MailRequest) => Promise<void>;

const CODE = /^[A-Z][A-Z0-9_]{1,30}$/;

/** A network error's code (ECONNREFUSED, ENOTFOUND, ...) and nothing else of it. */
function networkDetail(e: unknown): string {
  const err = e as { name?: string; code?: unknown; cause?: { code?: unknown; name?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError" || err?.cause?.name === "TimeoutError") return "timeout";
  if (err?.code === "EBLOCKED" || err?.cause?.code === "EBLOCKED") return "blocked address";
  const code = typeof err?.cause?.code === "string" ? err.cause.code : typeof err?.code === "string" ? err.code : "";
  return CODE.test(code) ? `network error (${code})` : "network error";
}

/** The first `max` bytes of an answer, as text. */
async function head(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
  }
  await reader.cancel();
  return Buffer.concat(parts).toString("utf8", 0, max);
}

/**
 * The wait a 429 or 503 asks for: the `Retry-After` header (seconds or a date), else Telegram's
 * `parameters.retry_after`. Only the number is taken from the answer.
 */
async function retryAfter(res: Response): Promise<number | undefined> {
  if (res.status !== 429 && res.status !== 503) return undefined;
  const header = res.headers.get("retry-after")?.trim();
  if (header) {
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(ms)) return Math.max(0, ms);
  }
  if (res.status !== 429) return undefined;
  const seconds = /"retry_after"\s*:\s*(\d{1,9})/.exec(await head(res, 2048).catch(() => ""))?.[1];
  return seconds === undefined ? undefined : Number(seconds) * 1000;
}

export async function sendHttp(req: HttpRequest, fetchFn: Fetch, timeoutMs = TIMEOUT_MS): Promise<void> {
  let res: Response;
  try {
    // redirect "manual": never followed, so secret headers never go to another host.
    res = await fetchFn(
      req.url,
      { method: req.method, headers: req.headers, ...(req.body === undefined ? {} : { body: req.body }), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) },
      { lan: !!req.lan },
    );
  } catch (e) {
    const detail = networkDetail(e);
    throw new DeliveryError(detail, detail !== "blocked address");
  }
  // The body is left unread, since a webhook may echo what it got; `retryAfter` alone looks at
  // the start of a 429's.
  const wait = await retryAfter(res);
  await res.body?.cancel().catch(() => {});
  if (res.ok) return;
  if (res.status >= 300 && res.status < 400) throw new DeliveryError(`HTTP ${res.status} (redirect not followed)`, false);
  throw new DeliveryError(`HTTP ${res.status}`, res.status === 429 || res.status >= 500 || res.status === 408, wait);
}

/** Wraps a nodemailer-style failure into a fixed-form detail (`SMTP 535`, `EAUTH`, `timeout`). */
export function mailError(e: unknown): DeliveryError {
  const err = e as { code?: unknown; responseCode?: unknown };
  // The egress policy refused the server (loopback, metadata, localhost...): final, like HTTP.
  if (e instanceof BlockedAddressError || err?.code === "EBLOCKED") return new DeliveryError("blocked address", false);
  const status = typeof err?.responseCode === "number" ? err.responseCode : undefined;
  const code = typeof err?.code === "string" && CODE.test(err.code) ? err.code : undefined;
  // 4xx replies are transient by definition (try again later); 5xx are final.
  if (status !== undefined) return new DeliveryError(`SMTP ${status}`, status >= 400 && status < 500);
  if (code === "ETIMEDOUT" || code === "ETIMEOUT") return new DeliveryError("timeout", true);
  if (code === "EAUTH") return new DeliveryError("EAUTH (login refused)", false);
  if (code === "ETLS" || code === "ESOCKET" || code === "ECONNECTION" || code === "EDNS") return new DeliveryError(code, true);
  return new DeliveryError(code ?? "email error", true);
}

/** One mail, from connect to the last reply. */
export const MAIL_DEADLINE_MS = 60_000;

/**
 * nodemailer, loaded when first used (most installs never send email). The TCP connection is
 * opened by `guardedConnect` (egress policy, DNS checked inside the connection) and handed to
 * nodemailer through `getSocket`; nodemailer then speaks SMTP over it and, for `secure`, runs
 * the TLS handshake on it itself (servername = the configured host). `allowed` is for tests.
 */
export function createNodemailerSend({
  allowed = SMTP_ALLOWED,
  deadlineMs = MAIL_DEADLINE_MS,
}: { allowed?: ReadonlySet<AddressClass>; deadlineMs?: number } = {}): SendMail {
  return async (req) => {
    let host: string;
    try {
      host = checkHostEgress(req.transport.host, allowed);
    } catch (e) {
      throw mailError(e);
    }
    const { createTransport } = await import("nodemailer");
    let socket: import("node:net").Socket | undefined;
    let late = false;
    const getSocket = (_opts: unknown, cb: (err: Error | null, socketOptions?: { connection: import("node:net").Socket }) => void) => {
      guardedConnect(host, req.transport.port, { allowed, timeoutMs: req.transport.connectionTimeout }).then(
        (connection) => {
          socket = connection;
          if (late) connection.destroy();
          else cb(null, { connection });
        },
        (e: Error) => cb(e),
      );
    };
    const transport = createTransport({ ...req.transport, host, getSocket } as Parameters<typeof createTransport>[0]);
    // nodemailer's own timeouts limit silence only: a server that trickles replies resets them.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        late = true;
        socket?.destroy();
        reject(Object.assign(new Error("mail deadline"), { code: "ETIMEDOUT" }));
      }, deadlineMs);
    });
    try {
      await Promise.race([transport.sendMail(req.mail), deadline]);
    } catch (e) {
      throw mailError(e);
    } finally {
      clearTimeout(timer);
      transport.close();
    }
  };
}

export const nodemailerSend: SendMail = createNodemailerSend();

export interface SendDeps {
  fetch: Fetch;
  sendMail: SendMail;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const realSendDeps = (): SendDeps => ({
  fetch: guardedFetch,
  sendMail: nodemailerSend,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
});

/** One attempt on one channel. Throws DeliveryError. */
export async function sendOnce(kind: ChannelKind, cfg: StoredChannel, m: Message, appUrl: string, deps: SendDeps): Promise<void> {
  const link = linkFor(appUrl, m.path);
  let req: PostRequest;
  switch (kind) {
    case "ntfy":
      req = buildNtfy(cfg as StoredChannel<"ntfy">, m, link);
      break;
    case "telegram":
      req = buildTelegram(cfg as StoredChannel<"telegram">, m, link);
      break;
    case "gotify":
      req = buildGotify(cfg as StoredChannel<"gotify">, m, link);
      break;
    case "webhook":
      req = buildWebhook(cfg as StoredChannel<"webhook">, m, link, deps.now());
      break;
    case "email": {
      const mail = buildEmail(cfg as StoredChannel<"email"> & FieldsOf["email"], m, link);
      try {
        await deps.sendMail(mail);
      } catch (e) {
        throw e instanceof DeliveryError ? e : mailError(e);
      }
      return;
    }
  }
  await sendHttp(req, deps.fetch);
}

/** Retries `attempt` while it fails with a retryable error, at most `retries` more times, waiting `backoff[i]` (+/- 20 %) between. */
export async function withRetry(
  attempt: () => Promise<void>,
  { retries = MAX_RETRIES, backoff = BACKOFF_MS, sleep }: { retries?: number; backoff?: readonly number[]; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      const err = e instanceof DeliveryError ? e : new DeliveryError("internal error", false);
      if (!err.retry || i >= retries) throw err;
      const base = backoff[Math.min(i, backoff.length - 1)] ?? 1000;
      const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
      await sleep(Math.max(jittered, Math.min(err.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS)));
    }
  }
}

/** Removes every secret value of `cfg` from `text` (defence in depth: details are fixed-form already). */
export function scrub(text: string, cfg: StoredChannel): string {
  let out = text;
  for (const v of Object.values(cfg.secrets as Record<string, string | undefined>)) if (v && v.length >= 4) out = out.split(v).join("•••");
  return out;
}
