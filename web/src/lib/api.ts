/** Thin typed client for the PocketPVE server (see docs/app-api.md). */
import { PATCH, applyPatch, hold } from "./delta.ts";
import type { Held } from "./delta.ts";
import { HOST_HEADER, getHostId } from "./host.ts";
import { REQUEST_HEADER, follow } from "./stuck.ts";

export class ApiError extends Error {
  status: number;
  errors: Record<string, string> | undefined;
  /** What the server wants first, e.g. "verify" (a fresh password or passkey check). */
  need: string | undefined;
  /** Proxmox gave no answer: "unreachable" when nothing was sent to it, "no-answer" after that. */
  code: string | undefined;
  /** The request ran out of time (status 0). */
  timedOut = false;
  /** Set on a write that got no answer: it may have been carried out all the same. */
  mayHaveRun?: boolean;
  constructor(status: number, message: string, errors?: Record<string, string>, need?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.errors = errors;
    this.need = need;
  }
  /** Network failure, proxy down or PVE unreachable (as opposed to a refused request). */
  get unreachable(): boolean {
    return this.status === 0 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}

export type Params = Record<string, string | number | boolean | null | undefined>;

let onUnauthorized: () => void = () => {};
/** Called once by the app shell: flips auth state so the login screen shows. */
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

let onLocked: () => void = () => {};
/** Called once: a 423 means the app lock of this device closed (server side), so the lock screen shows. */
export function setLockedHandler(fn: () => void): void {
  onLocked = fn;
}

function query(params?: Params): string {
  if (!params) return "";
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue;
    q.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

export interface RequestOptions {
  params?: Params;
  body?: unknown;
  signal?: AbortSignal;
  /** A 401 or 423 is only an error: no sign-out, no lock screen (the login call, and reads
   *  sent before `auth/me` has answered). */
  noAuthRedirect?: boolean;
  /** How long a GET may be silent: until its answer begins, and between any two pieces of it. A slow
   *  link takes as long as it needs. Writes never have a limit: they change the hypervisor, and
   *  giving up here would hide what happened. */
  timeoutMs?: number;
  /** Reads from this host instead of the selected one (loading a host ahead, lib/warm-host.ts). */
  host?: string;
  /** What the app still has of this answer: the server then sends only what changed. */
  held?: Held;
  /** Called with the response headers of a successful request, before it resolves. */
  onHeaders?: (headers: Headers) => void;
  /** The answer is JSON Lines: called with each value as soon as it is there. The request itself then
   *  resolves with nothing. */
  onValue?: (value: unknown) => void;
}

/** How long an answer to a request public/theme.js sent stays usable. */
export const EARLY_MS = 15_000;

declare global {
  interface Window {
    /** Sent by public/theme.js before the app's code had arrived. */
    ppEarly?: { at: number; host: string | null; sent: Record<string, Promise<Response> | undefined> };
  }
}

export function dropEarlyRequests(): void {
  if (typeof window !== "undefined") delete window.ppEarly;
}

/** The answer already on its way for this GET, if there is one: handed out once, only while
 *  fresh and only for the same host. A request that failed is sent again, also when it broke off in
 *  its body, so the body is read here; `heard` is called for every piece of it. */
export function takeEarly(url: string, init: RequestInit = {}, heard: () => void = () => {}): Promise<Response> | undefined {
  const early = typeof window === "undefined" ? undefined : window.ppEarly;
  const sent = early?.sent[url];
  if (!early || !sent || init.method !== "GET") return undefined;
  delete early.sent[url];
  const host = (init.headers as Record<string, string> | undefined)?.[HOST_HEADER] ?? null;
  if (host !== early.host || Date.now() - early.at > EARLY_MS) return undefined;
  const { signal } = init;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("The request was aborted", "AbortError"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort);
    sent
      .then(async (res) => {
        if (!signal?.aborted) heard();
        return new Response((await readBody(res, heard, undefined, signal)) || null, res);
      })
      .catch(() => fetch(url, init))
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener("abort", abort));
  });
}

/** The transport. The demo build answers every `/api` request in the browser, from a
 *  simulated backend loaded on first use (web/src/demo); the normal build has only `fetch`. */
export const apiFetch: (url: string, init?: RequestInit) => Promise<Response> = import.meta.env.VITE_DEMO
  ? async (url, init) => (await import("../demo/server.ts")).demoFetch(url, init)
  : (url, init) => takeEarly(url, init) ?? fetch(url, init);

/** API paths whose answer depends on the selected host (the X-PocketPVE-Host header). */
const HOST_SCOPED = ["/api/pve/", "/api/host/", "/api/forecast/", "/api/backups", "/api/backup-tests", "/api/console/"];

/** Whether a GET to `url` reads the selected host's data (and is dropped on a host switch). */
export function hostScoped(url: string): boolean {
  const path = url.split("?")[0]!;
  return HOST_SCOPED.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p || path.startsWith(`${p}/`)));
}

/** Above the server's own limit for one Proxmox read (15 s), so its answer arrives first. */
export const GET_TIMEOUT_MS = 20_000;
/** Reads the server builds from many Proxmox requests made one after another, and reads
 *  inside a container, which can wait for a running check (210 s) and then take 60 s. */
const SLOW_GETS: readonly [prefix: string, ms: number][] = [
  ["/api/backups", 120_000],
  ["/api/backup-tests/", 120_000],
  ["/api/forecast/", 60_000],
  ["/api/host/updates/", 300_000],
];
const timeoutFor = (url: string) => SLOW_GETS.find(([prefix]) => url.startsWith(prefix))?.[1] ?? GET_TIMEOUT_MS;

const notOurs = (status: number) => new ApiError(status, "The answer did not come from PocketPVE");

/** The body as text, or line by line. `heard` is called for every piece of it. `signal` stops a body
 *  whose request has none of its own: what is returned then is of no use. */
async function readBody(res: Response, heard: () => void, onLine?: (line: string) => void, signal?: AbortSignal | null): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (signal?.aborted) return "";
    heard();
    text += decoder.decode(value, { stream: !done });
    if (onLine) {
      const lines = text.split("\n");
      text = done ? "" : lines.pop()!;
      for (const line of lines) if (line) onLine(line);
    }
    if (done) return text;
  }
}

/** The response and its whole body. A GET is aborted after `timeoutMs` of silence, and until then sent
 *  again when its connection turns out to be dead (lib/stuck.ts). */
async function exchange(url: string, init: RequestInit, timeoutMs: number | undefined, onLine?: (line: string) => void): Promise<{ res: Response; text: string }> {
  const caller = init.signal;
  // Not AbortSignal.any / timeout(): some iPhones still in use lack them.
  let controller = new AbortController();
  let over = false;
  const abort = () => {
    over = true;
    controller.abort();
  };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(timer);
    if (timeoutMs === undefined) return;
    timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, timeoutMs);
  };
  if (timeoutMs !== undefined) {
    if (caller?.aborted) abort();
    caller?.addEventListener("abort", abort);
    heard();
    init = { ...init, signal: controller.signal };
  }
  const following = follow();
  const read = () =>
    following.read(
      (id) => {
        controller = new AbortController();
        if (over) controller.abort();
        return apiFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), [REQUEST_HEADER]: id }, signal: controller.signal });
      },
      () => controller.abort(),
    );
  try {
    // One that public/theme.js sent has no id to ask about.
    const res = await (timeoutMs === undefined ? apiFetch(url, init) : (takeEarly(url, init, heard) ?? read()));
    heard();
    return { res, text: await readBody(res, heard, res.ok ? onLine : undefined) };
  } catch (e) {
    // What was made of a line; the rest of the answer is of no use.
    if (e instanceof ApiError) {
      controller.abort();
      throw e;
    }
    if (caller?.aborted) throw new DOMException("The request was aborted", "AbortError");
    if (timedOut) {
      const error = new ApiError(0, "The PocketPVE server did not answer in time");
      error.timedOut = true;
      throw error;
    }
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "Cannot reach the PocketPVE server");
  } finally {
    following.end();
    clearTimeout(timer);
    caller?.removeEventListener("abort", abort);
  }
}

export async function request<T>(method: string, url: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  // Every request names the selected Proxmox host; none means the server's first.
  const host = opts.host ?? getHostId();
  if (host) headers[HOST_HEADER] = host;
  // On reads too: the server asks for it on those that make the node connect somewhere.
  headers["X-Requested-With"] = "pocketpve";
  const { held } = opts;
  if (held) {
    headers["If-None-Match"] = held.tag;
    headers["A-IM"] = PATCH;
  }
  const init: RequestInit = { method, headers, credentials: "same-origin" };
  if (opts.signal) init.signal = opts.signal;
  if (method !== "GET" && opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  const limit = method === "GET" ? (opts.timeoutMs ?? timeoutFor(url)) : undefined;
  const { onValue } = opts;
  const onLine =
    onValue &&
    ((line: string) => {
      if (getHostId() !== host) return;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw notOurs(200);
      }
      onValue(value);
    });
  const { res, text } = await exchange(url + query(opts.params), init, limit, onLine);
  // A read that was sent to the previous host must not land in the cache of the new one.
  // (Writes still resolve: they did happen, on the host they were sent to.) Only reads of
  // the selected host are dropped; the rest (session, overview, alerts, agents...) are the
  // same whichever host was selected. A read that named its host was never for the cache.
  if (method === "GET" && opts.host === undefined && getHostId() !== host && hostScoped(url)) throw new DOMException("The Proxmox host was switched", "AbortError");
  if (held && res.status === 304) return held.value as T;
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // A proxy's or a captive portal's page: the request never reached PocketPVE.
      if (res.ok) throw notOurs(res.status);
    }
  }

  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as { message?: unknown; errors?: unknown; need?: unknown; code?: unknown }) : {};
    const message =
      typeof obj.message === "string" && obj.message ? obj.message : res.statusText || `Request failed (${res.status})`;
    const errors =
      obj.errors && typeof obj.errors === "object" ? (obj.errors as Record<string, string>) : undefined;
    if (res.status === 401 && !opts.noAuthRedirect) onUnauthorized();
    if (res.status === 423 && !opts.noAuthRedirect) onLocked();
    const error = new ApiError(res.status, message.trim(), errors, typeof obj.need === "string" ? obj.need : undefined);
    if (typeof obj.code === "string") error.code = obj.code;
    throw error;
  }
  if (held && res.status === 226) data = applyPatch(held.value, data);
  const tag = res.headers.get("ETag");
  if (tag) hold(data, { tag, value: data, ...(res.status === 226 ? { from: held?.value } : {}) });
  opts.onHeaders?.(res.headers);
  return data as T;
}

/** Pending network configuration that the server copies out of PVE's top-level `changes`
 *  (`GET nodes/<node>/network`) into `X-PVE-Changes`: base64 of the UTF-8 diff text. */
export interface PveChanges {
  diff: string;
  /** The server cut the diff at 6 KiB (`X-PVE-Changes-Truncated: 1`). */
  truncated: boolean;
}

/** Decodes the `X-PVE-Changes` headers. Undefined when nothing is pending, the header is
 *  empty or it is not valid base64 / UTF-8. */
export function decodePveChanges(headers: Pick<Headers, "get">): PveChanges | undefined {
  const raw = headers.get("X-PVE-Changes")?.trim();
  if (!raw) return undefined;
  let diff: string;
  try {
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    diff = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (!diff.trim()) return undefined;
  return { diff, truncated: headers.get("X-PVE-Changes-Truncated")?.trim() === "1" };
}

/** Encode a PVE path given as segments, e.g. pvePath("nodes", node, "tasks", upid, "status"). */
export function pvePath(...segments: (string | number)[]): string {
  return segments.map((s) => encodeURIComponent(String(s))).join("/");
}

export type ReadOptions = Pick<RequestOptions, "noAuthRedirect" | "timeoutMs" | "host" | "held">;

const pveUrl = (path: string) => `/api/pve/${path.replace(/^\/+/, "")}`;

/** Proxmox passthrough. `path` is relative to /api2/json, e.g. "cluster/resources".
 *  Resolves with the unwrapped PVE `data`. Power actions resolve with a UPID string. */
export const pve = {
  get: <T>(path: string, params?: Params, signal?: AbortSignal, opts?: ReadOptions) =>
    request<T>("GET", pveUrl(path), { params, signal, ...opts }),
  /** Like `get`, plus the pending changes the server sends in `X-PVE-Changes`
   *  (only `nodes/<node>/network` has them). */
  getWithChanges: async <T>(path: string, params?: Params, signal?: AbortSignal) => {
    let changes: PveChanges | undefined;
    const data = await request<T>("GET", pveUrl(path), {
      params,
      signal,
      onHeaders: (h) => (changes = decodePveChanges(h)),
    });
    return { data, changes };
  },
  /** Like `get`, plus how many rows there are in all (`X-PVE-Total`), when PVE says. */
  getWithTotal: async <T>(path: string, params?: Params) => {
    let total: number | undefined;
    const data = await request<T>("GET", pveUrl(path), {
      params,
      onHeaders: (h) => {
        const raw = h.get("X-PVE-Total");
        total = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
      },
    });
    return { data, total };
  },
  post: <T = string>(path: string, body?: Params) => request<T>("POST", pveUrl(path), { body: body ?? {} }),
  put: <T = null>(path: string, body?: Params) => request<T>("PUT", pveUrl(path), { body: body ?? {} }),
  del: <T = string>(path: string, params?: Params) => request<T>("DELETE", pveUrl(path), { params }),
};

/** Non-PVE app routes. */
export const app = {
  get: <T>(path: string, signal?: AbortSignal, opts?: ReadOptions) => request<T>("GET", `/api/${path}`, { signal, ...opts }),
  post: <T>(path: string, body?: unknown, opts?: Pick<RequestOptions, "noAuthRedirect">) =>
    request<T>("POST", `/api/${path}`, { body: body ?? {}, ...opts }),
};

export interface Explained {
  /** A sentence for people. */
  text: string;
  /** What a technician would look up: a socket or HTTP code, the refused path. */
  code?: string;
  /** Who gave no answer: our server, or Proxmox behind it. Unset for a refusal. */
  silent?: "server" | "proxmox";
}

const PRIVILEGE = "[A-Za-z]+\\.[A-Za-z.]+";
const PERMISSION = new RegExp(`^Permission check failed \\((/[^,]*), (${PRIVILEGE}(?:\\s*[|,]\\s*${PRIVILEGE})*)\\)$`);

const connectText = (code: string) => {
  if (/REFUSED/i.test(code)) return "Proxmox refused the connection.";
  if (/TIMEOUT|TIMEDOUT/i.test(code)) return "No answer from Proxmox.";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i.test(code)) return "Proxmox's certificate was not accepted.";
  return "Cannot connect to Proxmox.";
};

export const MAY_STILL_RUN = "It may still run. Check Tasks before trying again.";

/** Whether a write that failed this way may have been carried out: it left, and no answer
 *  came back. The server says so for Proxmox; here it is also our own connection. */
export function noAnswer(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.code) return e.code === "no-answer";
  // Offline, nothing left the phone.
  if (e.status === 0) return globalThis.navigator?.onLine !== false;
  // A gateway in front of PocketPVE; our own "Proxmox ..." answers are refusals.
  return (e.status === 502 || e.status === 504) && !e.message.startsWith("Proxmox");
}

export function explainError(e: unknown): Explained {
  if (!(e instanceof ApiError)) return { text: e instanceof Error ? e.message : "Something went wrong" };
  if (e.mayHaveRun) return { text: `No answer. ${MAY_STILL_RUN}` };
  const { message, status } = e;
  let m = /^Proxmox is unreachable \((.*)\)$/.exec(message);
  if (m) return { text: connectText(m[1]!), code: m[1], silent: "proxmox" };
  if (message === "Proxmox did not answer in time") return { text: `${message}.`, silent: "proxmox" };
  m = /^Proxmox rejected the API token: (.*)$/.exec(message);
  if (m) return { text: "Proxmox rejected the API token. Check the token in the server settings.", code: m[1] };
  m = status === 403 ? PERMISSION.exec(message) : null;
  if (m) return { text: `The API token needs ${m[2]!.replace(/\s*\|\s*/g, " or ").replace(/\s*,\s*/g, " and ")}.`, code: m[1] };
  // pveproxy's own codes for a cluster node it could not pass the request on to.
  if (status === 595 || status === 596) return { text: "The node did not answer.", code: `${status} ${message}` };
  const detail = e.errors ? Object.entries(e.errors).map(([k, v]) => `${k}: ${String(v).trim()}`) : [];
  return { text: detail.length ? `${message} (${detail.join("; ")})` : message, ...(e.unreachable ? { silent: "server" as const } : {}) };
}

export function errorMessage(e: unknown): string {
  return explainError(e).text;
}
