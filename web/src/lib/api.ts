/** Thin typed client for the PocketPVE server (see docs/app-api.md). */
import { HOST_HEADER, getHostId } from "./host.ts";

export class ApiError extends Error {
  status: number;
  errors: Record<string, string> | undefined;
  /** What the server wants first, e.g. "verify" (a fresh password or passkey check). */
  need: string | undefined;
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
  /** Do not treat 401 as "session expired" (used by the login call itself). */
  noAuthRedirect?: boolean;
  /** Called with the response headers of a successful request, before it resolves. */
  onHeaders?: (headers: Headers) => void;
}

/** The transport. The demo build answers every `/api` request in the browser, from a
 *  simulated backend loaded on first use (web/src/demo); the normal build has only `fetch`. */
export const apiFetch: (url: string, init?: RequestInit) => Promise<Response> = import.meta.env.VITE_DEMO
  ? async (url, init) => (await import("../demo/server.ts")).demoFetch(url, init)
  : (url, init) => fetch(url, init);

/** API paths whose answer depends on the selected host (the X-PocketPVE-Host header). */
const HOST_SCOPED = ["/api/pve/", "/api/host/", "/api/forecast/", "/api/backups", "/api/backup-tests", "/api/console/"];

/** Whether a GET to `url` reads the selected host's data (and is dropped on a host switch). */
export function hostScoped(url: string): boolean {
  const path = url.split("?")[0]!;
  return HOST_SCOPED.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p || path.startsWith(`${p}/`)));
}

export async function request<T>(method: string, url: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  // Every request names the selected Proxmox host; none means the server's first.
  const host = getHostId();
  if (host) headers[HOST_HEADER] = host;
  const init: RequestInit = { method, headers, credentials: "same-origin" };
  if (opts.signal) init.signal = opts.signal;
  if (method !== "GET") {
    headers["X-Requested-With"] = "pocketpve";
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
  }

  let res: Response;
  try {
    res = await apiFetch(url + query(opts.params), init);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "Cannot reach the PocketPVE server");
  }

  const text = await res.text();
  // A read that was sent to the previous host must not land in the cache of the new one.
  // (Writes still resolve: they did happen, on the host they were sent to.) Only reads of
  // the selected host are dropped; the rest (session, overview, alerts, agents...) are the
  // same whichever host was selected.
  if (method === "GET" && getHostId() !== host && hostScoped(url)) throw new DOMException("The Proxmox host was switched", "AbortError");
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }

  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as { message?: unknown; errors?: unknown; need?: unknown }) : {};
    const message =
      typeof obj.message === "string" && obj.message ? obj.message : res.statusText || `Request failed (${res.status})`;
    const errors =
      obj.errors && typeof obj.errors === "object" ? (obj.errors as Record<string, string>) : undefined;
    if (res.status === 401 && !opts.noAuthRedirect) onUnauthorized();
    if (res.status === 423) onLocked();
    throw new ApiError(res.status, message.trim(), errors, typeof obj.need === "string" ? obj.need : undefined);
  }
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

const pveUrl = (path: string) => `/api/pve/${path.replace(/^\/+/, "")}`;

/** Proxmox passthrough. `path` is relative to /api2/json, e.g. "cluster/resources".
 *  Resolves with the unwrapped PVE `data`. Power actions resolve with a UPID string. */
export const pve = {
  get: <T>(path: string, params?: Params, signal?: AbortSignal) =>
    request<T>("GET", pveUrl(path), { params, signal }),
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
  post: <T = string>(path: string, body?: Params) => request<T>("POST", pveUrl(path), { body: body ?? {} }),
  put: <T = null>(path: string, body?: Params) => request<T>("PUT", pveUrl(path), { body: body ?? {} }),
  del: <T = string>(path: string, params?: Params) => request<T>("DELETE", pveUrl(path), { params }),
};

/** Non-PVE app routes. */
export const app = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>("GET", `/api/${path}`, { signal }),
  post: <T>(path: string, body?: unknown, opts?: Pick<RequestOptions, "noAuthRedirect">) =>
    request<T>("POST", `/api/${path}`, { body: body ?? {}, ...opts }),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const detail = e.errors ? Object.entries(e.errors).map(([k, v]) => `${k}: ${String(v).trim()}`) : [];
    return detail.length ? `${e.message} (${detail.join("; ")})` : e.message;
  }
  if (e instanceof Error) return e.message;
  return "Something went wrong";
}
