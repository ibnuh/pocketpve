/**
 * Notification channels besides Web Push: their settings, validation of API patches, and the
 * one function (`publicChannels`) that turns stored data into what the API may send. Secrets
 * (tokens, passwords, keys) live in `StoredChannel.secrets` and never leave the server: the
 * browser only learns whether each one is set. The webhook URL and the ntfy topic are stored
 * as fields but are credentials too, so they are never sent back either.
 */
import type { Severity } from "../types.ts";
import { checkHostEgress } from "./egress.ts";

export type ChannelKind = "ntfy" | "telegram" | "gotify" | "email" | "webhook";
export const CHANNEL_KINDS = ["ntfy", "telegram", "gotify", "email", "webhook"] as const satisfies readonly ChannelKind[];

export const CHANNEL_NAMES: Record<ChannelKind, string> = {
  ntfy: "ntfy",
  telegram: "Telegram",
  gotify: "Gotify",
  email: "Email",
  webhook: "Webhook",
};

/** The secret fields of each kind. Nothing else is secret. */
export const SECRET_FIELDS = {
  ntfy: ["token", "password"],
  telegram: ["botToken"],
  gotify: ["appToken"],
  email: ["password"],
  webhook: ["headerValue", "hmacKey"],
} as const satisfies Record<ChannelKind, readonly string[]>;
export type SecretField<K extends ChannelKind = ChannelKind> = (typeof SECRET_FIELDS)[K][number];

export interface ChannelCommon {
  enabled: boolean;
  /** Only alerts at this severity or above. */
  minSeverity: Severity;
  /** Also send when an alert clears (recovery from "unreachable" is always sent). */
  sendResolved: boolean;
}

export interface NtfyFields {
  server: string;
  topic: string;
  auth: "none" | "token" | "basic";
  username: string;
  tags: string[];
  /** On the owner's LAN: allows http:// (to a private address only). Off: https:// only. */
  lan: boolean;
}
export interface TelegramFields {
  chatId: string;
}
export interface GotifyFields {
  url: string;
  /** On the owner's LAN: allows http:// (to a private address only). Off: https:// only. */
  lan: boolean;
}
export interface EmailFields {
  host: string;
  port: number;
  /** `starttls`: plain connection upgraded with STARTTLS, required (587). `tls`: TLS from the start (465). */
  security: "starttls" | "tls";
  username: string;
  from: string;
  /** One or more addresses, comma separated. */
  to: string;
}
export interface WebhookFields {
  url: string;
  /** Name of the optional secret header (its value is the `headerValue` secret). */
  headerName: string;
  /** On the owner's LAN: allows http:// (to a private address only). Off: https:// only. */
  lan: boolean;
}

export interface FieldsOf {
  ntfy: NtfyFields;
  telegram: TelegramFields;
  gotify: GotifyFields;
  email: EmailFields;
  webhook: WebhookFields;
}

/** The result of the last delivery or test: what the "delivered 2 min ago" line shows. */
export interface LastResult {
  at: number;
  ok: boolean;
  /** Short and fixed-form: `HTTP 401`, `timeout`, `network error (ECONNREFUSED)`, `SMTP 535`. */
  detail?: string;
  test?: boolean;
}

export type StoredChannel<K extends ChannelKind = ChannelKind> = ChannelCommon &
  FieldsOf[K] & {
    secrets: Partial<Record<SecretField<K>, string>>;
    last: LastResult | null;
  };

export interface SummarySettings {
  enabled: boolean;
  /** Server-local time, `HH:MM`. */
  time: string;
  channels: ChannelKind[];
}

/**
 * The outage ping ("dead man's switch"): a URL of an outside monitor, requested after every
 * alert check. The URL usually holds a token, so it is a secret like the channels'.
 */
export interface StoredPing {
  enabled: boolean;
  /** On the owner's LAN: allows http:// (to a private address only). */
  lan: boolean;
  secrets: { url?: string };
  last: LastResult | null;
}

export interface ChannelsData {
  version: 1;
  /** The app's address as phones open it (`https://pve.example.com`), for links in messages. Empty: no links. */
  appUrl: string;
  channels: { [K in ChannelKind]: StoredChannel<K> };
  summary: SummarySettings;
  /** Server-local date (`YYYY-MM-DD`) of the last daily summary, so a restart neither repeats nor skips it. */
  summaryLastDate: string | null;
  summaryLast: LastResult | null;
  ping: StoredPing;
}

const common = (): ChannelCommon => ({ enabled: false, minSeverity: "warning", sendResolved: false });

export const DEFAULT_FIELDS: FieldsOf = {
  ntfy: { server: "https://ntfy.sh", topic: "", auth: "none", username: "", tags: [], lan: false },
  telegram: { chatId: "" },
  gotify: { url: "", lan: false },
  email: { host: "", port: 587, security: "starttls", username: "", from: "", to: "" },
  webhook: { url: "", headerName: "", lan: false },
};

export function defaultChannel<K extends ChannelKind>(kind: K): StoredChannel<K> {
  return { ...common(), ...structuredClone(DEFAULT_FIELDS[kind]), secrets: {}, last: null } as StoredChannel<K>;
}

export function defaultChannelsData(): ChannelsData {
  return {
    version: 1,
    appUrl: "",
    channels: {
      ntfy: defaultChannel("ntfy"),
      telegram: defaultChannel("telegram"),
      gotify: defaultChannel("gotify"),
      email: defaultChannel("email"),
      webhook: defaultChannel("webhook"),
    },
    summary: { enabled: false, time: "08:00", channels: [] },
    summaryLastDate: null,
    summaryLast: null,
    ping: { enabled: false, lan: false, secrets: {}, last: null },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasCtl = (s: string) => /[\x00-\x1f\x7f]/.test(s);
/** The secrets that go into a header as they are (the others are encoded, or never sent). */
const HEADER_SECRETS = new Set(["token", "appToken", "headerValue"]);
/** A header carries Latin-1 and nothing above it. */
const notForHeader = (s: string) => /[^\x00-\xff]/.test(s);

/* ------------------------------------------------------------------ field checks */

/** An https URL (http too with `allowHttp`) without credentials, or the reason it is not one. */
export function checkUrl(v: string, what = "URL", allowHttp = false): string | null {
  if (v.length > 500) return `${what} is too long`;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return `${what} must be a full http:// or https:// address`;
  }
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) return allowHttp ? `${what} must start with http:// or https://` : `${what} must start with https://`;
  if (u.username || u.password) return `${what} must not contain a user name or password (use the fields for those)`;
  if (u.hash) return `${what} must not contain #`;
  return null;
}

const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[[0-9A-Fa-f:.]+\]$/;
/** RFC 7230 token, and not one we set ourselves. */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADERS = /^(content-type|content-length|host|user-agent|x-pocketpve-(signature|timestamp|event)|connection|transfer-encoding)$/i;
export const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const NTFY_TAG = /^[A-Za-z0-9_+-]{1,32}$/;
const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const emailList = (v: string) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/* ------------------------------------------------------------------ patches */

type Errors = Record<string, string>;

/** The secrets that are sent to the channel's server (a signing key never is). */
const SENT_SECRETS: Record<ChannelKind, readonly string[]> = {
  ntfy: ["token", "password"],
  telegram: [],
  gotify: ["appToken"],
  email: ["password"],
  webhook: ["headerValue"],
};

/**
 * Fields that are credentials all the same: a webhook URL often holds a token, and on a public
 * ntfy server whoever knows the topic reads the messages. Written, never read back.
 */
const HIDDEN_FIELDS: Partial<Record<ChannelKind, readonly string[]>> = { ntfy: ["topic"], webhook: ["url"] };

/** The server a channel talks to; empty when it has none yet, or always the same one. */
function destination(kind: ChannelKind, c: Record<string, unknown>): string {
  if (kind === "email") return String(c.host).toLowerCase();
  const url = kind === "ntfy" ? c.server : kind === "telegram" ? "" : c.url;
  return typeof url === "string" && URL.canParse(url) ? new URL(url).origin : "";
}

/**
 * Merges a partial channel into `current`. Secrets go in `secrets`: a string replaces one,
 * `null` clears it, a missing key keeps it, unless the channel now points to another server:
 * a secret is sent only where it was entered for, so it has to be entered again. (Pointing a
 * channel at a server of one's own would otherwise read it out.) Returns the changed field
 * names (never values), for the activity log.
 */
export function applyChannelPatch<K extends ChannelKind>(
  kind: K,
  current: StoredChannel<K>,
  patch: unknown,
  /** `stored`: reading channels.json back. A host saved before the egress rule existed is kept (sending reports "blocked address"). */
  { stored = false }: { stored?: boolean } = {},
): { channel: StoredChannel<K>; changed: string[] } | { errors: Errors } {
  if (!isRecord(patch)) return { errors: { body: "must be a JSON object" } };
  const next = structuredClone(current) as unknown as Record<string, unknown> & { secrets: Record<string, string> };
  const errors: Errors = {};
  const changed = new Set<string>();
  const set = (key: string, value: unknown) => {
    if (JSON.stringify(next[key]) !== JSON.stringify(value)) changed.add(key);
    next[key] = value;
  };
  const str = (key: string, max: number, check?: (v: string) => string | null, opts: { trim?: boolean } = {}) => {
    const v = patch[key];
    if (v === undefined) return;
    if (typeof v !== "string") return void (errors[key] = "must be a string");
    const s = opts.trim === false ? v : v.trim();
    if (s.length > max) return void (errors[key] = `must be at most ${max} characters`);
    if (hasCtl(s)) return void (errors[key] = "must not contain control characters");
    const problem = s && check ? check(s) : null;
    if (problem) return void (errors[key] = problem);
    set(key, s);
  };
  const oneOf = <T extends string>(key: string, values: readonly T[]) => {
    const v = patch[key];
    if (v === undefined) return;
    if (values.includes(v as T)) set(key, v);
    else errors[key] = `must be one of ${values.join(", ")}`;
  };
  const bool = (key: string) => {
    const v = patch[key];
    if (v === undefined) return;
    if (typeof v === "boolean") set(key, v);
    else errors[key] = "must be true or false";
  };

  const allowed = new Set<string>(["enabled", "minSeverity", "sendResolved", "secrets", ...Object.keys(DEFAULT_FIELDS[kind])]);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) errors[key] = "unknown field";

  bool("enabled");
  bool("sendResolved");
  if (kind === "ntfy" || kind === "gotify" || kind === "webhook") bool("lan");
  oneOf("minSeverity", ["warning", "critical"] as const);

  switch (kind) {
    case "ntfy": {
      str("server", 500, (v) => checkUrl(v, "Server", true));
      str("topic", 64, (v) => (NTFY_TOPIC.test(v) ? null : "letters, digits, - and _ only (at most 64)"));
      oneOf("auth", ["none", "token", "basic"] as const);
      str("username", 200);
      if (patch.tags !== undefined) {
        const raw = patch.tags;
        const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
        if (!list || list.some((t) => typeof t !== "string")) errors.tags = "must be a list of tags";
        else {
          const tags = [...new Set((list as string[]).map((t) => t.trim()).filter(Boolean))];
          if (tags.length > 10) errors.tags = "at most 10 tags";
          else if (tags.some((t) => !NTFY_TAG.test(t))) errors.tags = "tags are letters, digits, _, + and - (at most 32 each)";
          else set("tags", tags);
        }
      }
      break;
    }
    case "telegram":
      str("chatId", 40, (v) => (CHAT_ID.test(v) ? null : "a numeric chat id (groups start with -) or @channelname"));
      break;
    case "gotify":
      str("url", 500, (v) => checkUrl(v, "Server", true));
      break;
    case "email": {
      str("host", 253, (v) => {
        if (!HOSTNAME.test(v)) return "must be a host name or IP address";
        if (stored) return null;
        try {
          checkHostEgress(v);
        } catch {
          return "must not be this server (localhost), a loopback, link-local or reserved address";
        }
        return null;
      });
      if (patch.port !== undefined) {
        const p = patch.port;
        if (typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535) set("port", p);
        else errors.port = "must be a port number (1-65535)";
      }
      oneOf("security", ["starttls", "tls"] as const);
      str("username", 200);
      str("from", 254, (v) => (EMAIL.test(v.replace(/^.*<([^>]+)>\s*$/, "$1")) ? null : "must be an email address"));
      str("to", 1000, (v) => {
        const list = emailList(v);
        if (list.length > 10) return "at most 10 addresses";
        return list.every((a) => EMAIL.test(a)) ? null : "must be email addresses, comma separated";
      });
      break;
    }
    case "webhook":
      str("url", 500, (v) => checkUrl(v, "URL", true));
      str("headerName", 64, (v) => (!HEADER_NAME.test(v) ? "must be a header name (letters, digits, -)" : RESERVED_HEADERS.test(v) ? "this header is set by PocketPVE" : null));
      break;
  }

  // A first server counts as a move too: a secret saved without one was not entered for it.
  const moved = destination(kind, next) !== destination(kind, current as unknown as Record<string, unknown>);
  const forgotten = new Set<string>();
  if (moved)
    for (const name of SENT_SECRETS[kind]) {
      if (next.secrets[name] === undefined) continue;
      delete next.secrets[name];
      forgotten.add(name);
      changed.add(name);
    }
  // The ntfy topic is sent to the server too. (`stored` reads one field at a time: no move.)
  if (moved && !stored && kind === "ntfy" && patch.topic === undefined && next.topic) {
    set("topic", "");
    forgotten.add("topic");
  }

  if (patch.secrets !== undefined) {
    if (!isRecord(patch.secrets)) errors.secrets = "must be an object";
    else {
      const names = SECRET_FIELDS[kind] as readonly string[];
      const secrets = next.secrets as Record<string, string>;
      for (const [name, v] of Object.entries(patch.secrets)) {
        const path = `secrets.${name}`;
        if (!names.includes(name)) errors[path] = "unknown secret";
        else if (v === null || v === "") {
          if (secrets[name] !== undefined) changed.add(name);
          delete secrets[name];
        } else if (typeof v !== "string") errors[path] = "must be a string or null";
        else if (v.length > 1000) errors[path] = "must be at most 1000 characters";
        else if (hasCtl(v)) errors[path] = "must not contain control characters";
        else if (HEADER_SECRETS.has(name) && notForHeader(v))
          errors[path] = "has a character that cannot be sent in an HTTP header (look for a curly quote or “…” picked up when copying)";
        else {
          if (secrets[name] !== v) changed.add(name);
          secrets[name] = v;
        }
      }
    }
  }

  // http:// only for a server the owner marked as on the LAN (and then only to a private address).
  const urlKey = kind === "ntfy" ? "server" : kind === "gotify" || kind === "webhook" ? "url" : null;
  if (urlKey && !errors[urlKey] && typeof next[urlKey] === "string" && /^http:/i.test(next[urlKey] as string) && !next.lan)
    errors[urlKey] = "http:// only for a server on your LAN (turn on \"On my LAN\"); otherwise use https://";

  if (Object.keys(errors).length) return { errors };
  const channel = next as unknown as StoredChannel<K>;
  if (channel.enabled) {
    const missing = missingFields(kind, channel);
    const why = (m: string) => (forgotten.has(m.replace(/^secrets\./, "")) ? "enter it again: the stored one was for another server" : "is needed to turn the channel on");
    if (missing.length) return { errors: Object.fromEntries(missing.map((m) => [m, why(m)])) };
  }
  return { channel, changed: [...changed] };
}

/** What a channel still needs before it can send (field names, `secrets.x` for secrets). */
export function missingFields<K extends ChannelKind>(kind: K, ch: StoredChannel<K>): string[] {
  const c = ch as unknown as Record<string, unknown> & { secrets: Record<string, string | undefined> };
  const need: string[] = [];
  const req = (key: string) => {
    if (!c[key]) need.push(key);
  };
  const secret = (key: string) => {
    if (!c.secrets[key]) need.push(`secrets.${key}`);
  };
  switch (kind) {
    case "ntfy":
      req("server");
      req("topic");
      if (c.auth === "token") secret("token");
      if (c.auth === "basic") {
        req("username");
        secret("password");
      }
      break;
    case "telegram":
      secret("botToken");
      req("chatId");
      break;
    case "gotify":
      req("url");
      secret("appToken");
      break;
    case "email":
      req("host");
      req("from");
      req("to");
      if (c.username) secret("password");
      break;
    case "webhook":
      req("url");
      if (c.headerName) secret("headerValue");
      break;
  }
  return need;
}

export function applyGlobalPatch(current: ChannelsData, patch: unknown): { appUrl: string; summary: SummarySettings; changed: string[] } | { errors: Errors } {
  if (!isRecord(patch)) return { errors: { body: "must be a JSON object" } };
  const errors: Errors = {};
  const changed: string[] = [];
  let appUrl = current.appUrl;
  const summary = structuredClone(current.summary);
  for (const key of Object.keys(patch)) if (key !== "appUrl" && key !== "summary") errors[key] = "unknown field";
  if (patch.appUrl !== undefined) {
    const v = typeof patch.appUrl === "string" ? patch.appUrl.trim().replace(/(?<![\s/])[\s/]+$/, "") : null;
    const problem = v === null ? "must be a string" : v ? checkUrl(v, "The app address") : null;
    if (problem) errors.appUrl = problem;
    else if (v !== appUrl) {
      appUrl = v!;
      changed.push("appUrl");
    }
  }
  if (patch.summary !== undefined) {
    const s = patch.summary;
    if (!isRecord(s)) errors.summary = "must be an object";
    else {
      if (s.enabled !== undefined) {
        if (typeof s.enabled === "boolean") summary.enabled = s.enabled;
        else errors["summary.enabled"] = "must be true or false";
      }
      if (s.time !== undefined) {
        if (typeof s.time === "string" && TIME.test(s.time)) summary.time = s.time;
        else errors["summary.time"] = "must be a time like 08:00";
      }
      if (s.channels !== undefined) {
        if (Array.isArray(s.channels) && s.channels.every((k) => CHANNEL_KINDS.includes(k as ChannelKind)))
          summary.channels = [...new Set(s.channels as ChannelKind[])];
        else errors["summary.channels"] = `must be a list of ${CHANNEL_KINDS.join(", ")}`;
      }
      if (JSON.stringify(summary) !== JSON.stringify(current.summary)) changed.push("summary");
    }
  }
  if (Object.keys(errors).length) return { errors };
  return { appUrl, summary, changed };
}

/** A partial `{ enabled, lan, url }`; `url: null` (or "") forgets it, a missing key keeps it. */
export function applyPingPatch(current: StoredPing, patch: unknown): { ping: StoredPing; changed: string[] } | { errors: Errors } {
  if (!isRecord(patch)) return { errors: { body: "must be a JSON object" } };
  const errors: Errors = {};
  const changed: string[] = [];
  const next = structuredClone(current);
  for (const key of Object.keys(patch)) if (!["enabled", "lan", "url"].includes(key)) errors[key] = "unknown field";
  for (const key of ["enabled", "lan"] as const) {
    const v = patch[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean") errors[key] = "must be true or false";
    else if (v !== next[key]) {
      next[key] = v;
      changed.push(key);
    }
  }
  if (patch.url !== undefined) {
    const v = patch.url === null ? "" : typeof patch.url === "string" ? patch.url.trim() : null;
    const problem = v === null ? "must be a string or null" : hasCtl(v) ? "must not contain control characters" : v ? checkUrl(v, "URL", true) : null;
    if (problem) errors.url = problem;
    else if (v !== (next.secrets.url ?? "")) {
      if (v) next.secrets.url = v;
      else delete next.secrets.url;
      next.last = null;
      changed.push("url");
    }
  }
  if (!errors.url && next.secrets.url && /^http:/i.test(next.secrets.url) && !next.lan)
    errors.url = 'http:// only for a server on your LAN (turn on "On my LAN"); otherwise use https://';
  if (!errors.url && next.enabled && !next.secrets.url) errors.url = "is needed to turn the ping on";
  if (Object.keys(errors).length) return { errors };
  return { ping: next, changed };
}

function normalizePing(raw: unknown): StoredPing {
  const off = defaultChannelsData().ping;
  if (!isRecord(raw)) return off;
  const url = isRecord(raw.secrets) ? raw.secrets.url : undefined;
  const r = applyPingPatch(off, { lan: raw.lan === true, url: typeof url === "string" ? url : "", enabled: raw.enabled === true });
  return "ping" in r ? { ...r.ping, last: normalizeLast(raw.last) } : off;
}

/** Stored data over the defaults; anything malformed falls back to its default. */
export function normalizeChannelsData(raw: unknown): ChannelsData {
  const out = defaultChannelsData();
  if (!isRecord(raw)) return out;
  // One field at a time, so one bad value does not reset the others.
  const summary = isRecord(raw.summary) ? { ...raw.summary } : {};
  if (Array.isArray(summary.channels)) summary.channels = summary.channels.filter((k) => CHANNEL_KINDS.includes(k as ChannelKind));
  for (const patch of [{ appUrl: raw.appUrl ?? "" }, ...Object.entries(summary).map(([k, v]) => ({ summary: { [k]: v } }))]) {
    const g = applyGlobalPatch(out, patch);
    if ("appUrl" in g) Object.assign(out, { appUrl: g.appUrl, summary: g.summary });
  }
  if (typeof raw.summaryLastDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.summaryLastDate)) out.summaryLastDate = raw.summaryLastDate;
  out.summaryLast = normalizeLast(raw.summaryLast);
  out.ping = normalizePing(raw.ping);
  const chans = isRecord(raw.channels) ? raw.channels : {};
  for (const kind of CHANNEL_KINDS) {
    const c = chans[kind];
    if (!isRecord(c)) continue;
    // Field by field, so one bad value does not lose the rest (and a channel whose secret is
    // missing stays saved but off).
    let ch = defaultChannel(kind) as StoredChannel;
    const { secrets, last, enabled, ...fields } = c;
    // `lan` first: an http:// address is only valid with it.
    for (const [k, v] of Object.entries(fields).sort(([a], [b]) => (a === "lan" ? -1 : b === "lan" ? 1 : 0))) {
      const r = applyChannelPatch(kind, ch as StoredChannel<typeof kind>, { [k]: v }, { stored: true });
      if ("channel" in r) ch = r.channel as StoredChannel;
    }
    if (isRecord(secrets))
      for (const name of SECRET_FIELDS[kind] as readonly string[])
        if (typeof secrets[name] === "string" && secrets[name]) (ch.secrets as Record<string, string>)[name] = secrets[name];
    if (enabled === true && !missingFields(kind, ch as StoredChannel<typeof kind>).length) ch.enabled = true;
    ch.last = normalizeLast(last);
    (out.channels as Record<ChannelKind, StoredChannel>)[kind] = ch;
  }
  return out;
}

function normalizeLast(v: unknown): LastResult | null {
  if (!isRecord(v) || typeof v.at !== "number" || typeof v.ok !== "boolean") return null;
  const r: LastResult = { at: v.at, ok: v.ok };
  if (typeof v.detail === "string") r.detail = v.detail.slice(0, 80);
  if (v.test === true) r.test = true;
  return r;
}

/* ------------------------------------------------------------------ what the API sends */

export type PublicChannel = ChannelCommon & Record<string, unknown> & {
  kind: ChannelKind;
  name: string;
  /** Webhook: is a URL saved, and its scheme and host (never the path or query). */
  urlSet?: boolean;
  target?: string | null;
  /** ntfy: is a topic saved? */
  topicSet?: boolean;
  /** Per secret field: is it set? Never the value. */
  secrets: Record<string, boolean>;
  /** Fields still needed before it can send (empty when ready). */
  missing: string[];
  last: LastResult | null;
};

export interface PublicChannels {
  appUrl: string;
  channels: PublicChannel[];
  summary: SummarySettings & { lastDate: string | null; last: LastResult | null };
  ping: PublicPing;
}

export interface PublicPing {
  enabled: boolean;
  lan: boolean;
  urlSet: boolean;
  /** Scheme and host of the URL, never the path or query that hold the token. */
  target: string | null;
  last: LastResult | null;
}

export function publicPing({ enabled, lan, secrets, last }: StoredPing): PublicPing {
  const url = secrets.url;
  return { enabled, lan, urlSet: !!url, target: url ? new URL(url).origin : null, last };
}

export function publicChannel<K extends ChannelKind>(kind: K, ch: StoredChannel<K>): PublicChannel {
  const { secrets, last, enabled, minSeverity, sendResolved } = ch;
  const fields: Record<string, unknown> = {};
  const all = ch as unknown as Record<string, unknown>;
  // Only the declared public fields of this kind, by name: nothing else can slip through.
  for (const key of Object.keys(DEFAULT_FIELDS[kind])) if (!HIDDEN_FIELDS[kind]?.includes(key)) fields[key] = structuredClone(all[key]);
  if (kind === "ntfy") fields.topicSet = !!all.topic;
  if (kind === "webhook") {
    const url = String(all.url ?? "");
    fields.urlSet = !!url;
    fields.target = URL.canParse(url) ? new URL(url).origin : null;
  }
  const set: Record<string, boolean> = {};
  for (const name of SECRET_FIELDS[kind] as readonly string[]) set[name] = typeof (secrets as Record<string, unknown>)[name] === "string";
  return { ...fields, kind, name: CHANNEL_NAMES[kind], enabled, minSeverity, sendResolved, secrets: set, missing: missingFields(kind, ch), last };
}

export function publicChannels(d: ChannelsData): PublicChannels {
  return {
    appUrl: d.appUrl,
    channels: CHANNEL_KINDS.map((k) => publicChannel(k, d.channels[k] as StoredChannel<typeof k>)),
    summary: { ...d.summary, lastDate: d.summaryLastDate, last: d.summaryLast },
    ping: publicPing(d.ping),
  };
}
