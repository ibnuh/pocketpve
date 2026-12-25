import { Agent, fetch } from "undici";
import { WebSocket } from "ws";
import type { HostConfig } from "./config.ts";
import { createReadCache } from "./readcache.ts";
import { pveTls, WS_HANDSHAKE_TIMEOUT_MS } from "./tls.ts";

export class PveError extends Error {
  status: number;
  errors?: Record<string, string>;
  /** Set when Proxmox gave no answer: "unreachable" means nothing was sent to it,
   *  "no-answer" that the request left and what became of it is unknown. */
  code?: "unreachable" | "no-answer";

  constructor(status: number, message: string, errors?: Record<string, string>, code?: PveError["code"]) {
    super(message);
    this.status = status;
    if (errors) this.errors = errors;
    if (code) this.code = code;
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
  /** GET only: asks the host even while it counts as down (what finds out that it is back). */
  probe?: boolean;
}

export const GET_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 60_000;
/** Far above any real answer (a long task log is a few MB); a longer one is not read into memory. */
export const MAX_REPLY_BYTES = 32 * 1024 * 1024;
/** A TCP + TLS connect that takes longer than this fails: a dead host answers 502 early. */
export const CONNECT_TIMEOUT_MS = 5_000;
/** After a failed connect, reads fail with the same error this long while one of them asks again. */
export const DOWN_WINDOW_MS = 5_000;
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

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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
    if (method === "GET" && options.maxAgeMs !== undefined && !options.probe) {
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

export function createPve(config: HostConfig, { connectTimeoutMs = CONNECT_TIMEOUT_MS, now = Date.now, maxReply = MAX_REPLY_BYTES } = {}): Pve {
  const tls = pveTls(config, connectTimeoutMs);
  const authorization = `PVEAPIToken=${config.tokenId}=${config.tokenSecret}`;
  const base = `${config.pveUrl.origin}/api2/json/`;

  // pveproxy runs only three workers, so a handful of reused connections is plenty.
  const dispatcher = new Agent({
    connections: 4,
    pipelining: 1,
    // pveproxy speaks HTTP/1.1 only. With HTTP/2 on offer, undici connects for one queued
    // request at a time until it knows: six reads to a dead host took six connect timeouts.
    allowH2: false,
    keepAliveTimeout: 4000, // pveproxy drops idle connections after 5 s
    connect: tls.undici,
  });

  /** The last connect failed; cleared by any answer from the host. */
  let down: { error: PveError; at: number } | null = null;
  let probing = false;
  /** Reads not yet on a connection: a failed connect is their answer too. */
  const waiting = new Set<AbortController>();

  async function probe(method: string, path: string, options: RequestOptions): Promise<PveResult> {
    probing = true;
    try {
      return await send(method, path, options);
    } finally {
      probing = false;
    }
  }

  async function request(method: string, path: string, options: RequestOptions = {}): Promise<PveResult> {
    if (method !== "GET" || options.probe || !down) return send(method, path, options);
    if (!probing) {
      // Old news: this read asks again itself, and the ones behind it wait for what it finds.
      if (now() - down.at >= DOWN_WINDOW_MS) return probe(method, path, options);
      void probe("GET", "version", {}).catch(() => {});
    }
    throw down.error;
  }

  /** The body as text, up to `maxReply` bytes: a guest agent decides how long its answer is. */
  async function readBody({ body }: { body: unknown }): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    // Throwing cancels the rest.
    for await (const chunk of (body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxReply) throw new PveError(502, "Proxmox sent an answer that is too long");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function send(method: string, path: string, options: RequestOptions): Promise<PveResult> {
    const isGet = method === "GET";
    const headers: Record<string, string> = { authorization, accept: "application/json" };
    if (options.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";

    let status: number;
    let statusText: string;
    let text: string;
    let sent = false;
    const cancel = new AbortController();
    if (isGet && !options.probe) waiting.add(cancel);
    try {
      const res = await fetch(base + path, {
        method,
        headers,
        body: options.form,
        dispatcher: dispatcher.compose((dispatch) => (opts, handler) => {
          // Called when the request is about to be written to a connection.
          const start = handler.onRequestStart;
          handler.onRequestStart = function (controller, context) {
            sent = true;
            waiting.delete(cancel);
            start?.call(this, controller, context);
          };
          return dispatch(opts, handler);
        }),
        redirect: "manual",
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(options.timeoutMs ?? (isGet ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS))]),
      });
      down = null;
      status = res.status;
      statusText = res.statusText;
      text = await readBody(res);
    } catch (e) {
      if (e instanceof PveError) throw e;
      if (cancel.signal.aborted) throw cancel.signal.reason;
      const err = e as Error & { cause?: Error & { code?: string } };
      const code = sent ? "no-answer" : "unreachable";
      if (err.name === "TimeoutError" || err.name === "AbortError") throw new PveError(504, "Proxmox did not answer in time", undefined, code);
      const detail = err.cause?.code ?? err.cause?.message ?? err.message;
      const error = new PveError(502, `Proxmox is unreachable (${detail})`, undefined, code);
      if (!sent) {
        down = { error, at: now() };
        for (const read of waiting) read.abort(error);
        waiting.clear();
      }
      throw error;
    } finally {
      waiting.delete(cancel);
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
        handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS,
        perMessageDeflate: false,
        maxPayload: 16 * 1024 * 1024,
      }),
    close: () => dispatcher.close(),
  };
}
