import { Agent, fetch } from "undici";
import { WebSocket } from "ws";
import type { HostConfig } from "./config.ts";
import { createReadCache } from "./readcache.ts";
import { pveTls } from "./tls.ts";

export class PveError extends Error {
  status: number;
  errors?: Record<string, string>;

  constructor(status: number, message: string, errors?: Record<string, string>) {
    super(message);
    this.status = status;
    if (errors) this.errors = errors;
  }
}

export interface PveResult {
  status: number;
  data: unknown;
  /** PVE's top-level `changes` (pending network configuration diff), when it sent one. */
  changes?: string;
}

export interface RequestOptions {
  /** Already form-encoded body. */
  form?: string;
  /** How long this caller waits (15 s for a GET, 60 s otherwise). */
  timeoutMs?: number;
  /**
   * GET only: share the read with every other caller of the same path. A cached answer up to
   * this old is used (0: none, only concurrent identical GETs are de-duplicated). The shared
   * request itself always runs with the full GET timeout; `timeoutMs` bounds only this wait.
   * Every write to the host drops the cache.
   */
  maxAgeMs?: number;
}

export const GET_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 60_000;
/** A TCP + TLS connect that takes longer than this fails: a dead host answers 502 early. */
export const CONNECT_TIMEOUT_MS = 5_000;
/** Shared reads per host: nothing older than SHARED_TTL_MS, at most SHARED_MAX entries. */
export const SHARED_TTL_MS = 30_000;
export const SHARED_MAX = 32;

export interface Pve {
  /** `path` is relative to `/api2/json/`, already encoded, and may carry a query string. */
  request(method: string, path: string, options?: RequestOptions): Promise<PveResult>;
  /** Opens `wss://<pve>/api2/json/<path>` with the API token and the pinned TLS trust. */
  websocket(path: string): WebSocket;
  /** Name of the node this API endpoint runs on; cached after the first success. */
  localNode(): Promise<string | null>;
  close(): Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Turns a PVE error response into `{ message, errors }`, using the status line when the body says nothing. */
export function pveErrorFrom(status: number, statusText: string, body: unknown): PveError {
  const b = isRecord(body) ? body : {};
  const errors = isRecord(b.errors) && Object.keys(b.errors).length
    ? Object.fromEntries(Object.entries(b.errors).map(([k, v]) => [k, String(v).trim()]))
    : undefined;
  const message = (typeof b.message === "string" && b.message.trim()) || statusText.trim() || `PVE error ${status}`;
  return new PveError(status, message, errors);
}

const SHARED = Symbol("sharedReads");

/**
 * The client with a shared read cache in front (one per host, see RequestOptions.maxAgeMs):
 * the alert checker, the overview and the passthrough read cluster/resources, tasks and node
 * status, and share the answer. Every write through it drops the cache. Wrapping twice is a no-op.
 */
export function withSharedReads(pve: Pve, options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}): Pve {
  if ((pve as Pve & { [SHARED]?: true })[SHARED]) return pve;
  const shared = createReadCache((path) => pve.request("GET", path), { ttlMs: SHARED_TTL_MS, maxEntries: SHARED_MAX, ...options });
  async function request(method: string, path: string, options: RequestOptions = {}): Promise<PveResult> {
    if (method === "GET" && options.maxAgeMs !== undefined) {
      const read = shared.get(path, options.maxAgeMs);
      return options.timeoutMs === undefined ? read : within(read, options.timeoutMs);
    }
    try {
      return await pve.request(method, path, options);
    } finally {
      // Anything cached may describe the host before this write.
      if (method !== "GET") shared.invalidate();
    }
  }
  return Object.assign(Object.create(pve) as Pve, {
    request,
    localNode: () => pve.localNode(),
    websocket: (path: string) => pve.websocket(path),
    close: () => pve.close(),
    [SHARED]: true,
  });
}

/** `p`, or a 504 PveError after `ms` (the work itself goes on for its other callers). */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PveError(504, "Proxmox did not answer in time")), ms);
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e: unknown) => (clearTimeout(timer), reject(e)),
    );
  });
}

export function createPve(config: HostConfig): Pve {
  const tls = pveTls(config, CONNECT_TIMEOUT_MS);
  const authorization = `PVEAPIToken=${config.tokenId}=${config.tokenSecret}`;
  const base = `${config.pveUrl.origin}/api2/json/`;

  // pveproxy runs only three workers, so a handful of reused connections is plenty.
  const dispatcher = new Agent({
    connections: 4,
    pipelining: 1,
    keepAliveTimeout: 4000, // pveproxy drops idle connections after 5 s
    connect: tls.undici,
  });

  async function request(method: string, path: string, options: RequestOptions = {}): Promise<PveResult> {
    const isGet = method === "GET";
    const headers: Record<string, string> = { authorization, accept: "application/json" };
    if (options.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";

    let status: number;
    let statusText: string;
    let text: string;
    try {
      const res = await fetch(base + path, {
        method,
        headers,
        body: options.form,
        dispatcher,
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? (isGet ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS)),
      });
      status = res.status;
      statusText = res.statusText;
      text = await res.text();
    } catch (e) {
      const err = e as Error & { cause?: Error & { code?: string } };
      if (err.name === "TimeoutError" || err.name === "AbortError") throw new PveError(504, "Proxmox did not answer in time");
      const detail = err.cause?.code ?? err.cause?.message ?? err.message;
      throw new PveError(502, `Proxmox is unreachable (${detail})`);
    }

    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (status < 200 || status >= 300) throw pveErrorFrom(status, statusText, body);
    if (!isRecord(body)) throw new PveError(502, "Proxmox sent an unexpected response");
    const result: PveResult = { status, data: body.data ?? null };
    if (typeof body.changes === "string" && body.changes !== "") result.changes = body.changes;
    return result;
  }

  let node: string | null = null;
  async function localNode(): Promise<string | null> {
    if (node) return node;
    try {
      const { data } = await request("GET", "cluster/status");
      const entries = Array.isArray(data) ? data.filter(isRecord) : [];
      const local = entries.find((e) => e.type === "node" && Number(e.local) === 1);
      if (local && typeof local.name === "string") node = local.name;
    } catch {
      // Stay null; the next call tries again.
    }
    return node;
  }

  return {
    request,
    localNode,
    websocket: (path) =>
      new WebSocket(`wss://${config.pveUrl.host}/api2/json/${path}`, ["binary"], {
        ...tls.ws,
        headers: { Authorization: authorization },
        handshakeTimeout: 10_000,
        perMessageDeflate: false,
        maxPayload: 16 * 1024 * 1024,
      }),
    close: () => dispatcher.close(),
  };
}
