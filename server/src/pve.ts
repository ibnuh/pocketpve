import { setImmediate } from "node:timers/promises";
import { Agent, fetch } from "undici";
import { WebSocket } from "ws";
import type { HostConfig } from "./config.ts";
import { createLimit } from "./limit.ts";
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
  /** PVE's top-level `total` (how many rows there are, whatever `start` and `limit` say). */
  total?: number;
}

export interface RequestOptions {
  /** Already form-encoded body. */
  form?: string;
  /** How long this caller waits (15 s for a GET, 60 s otherwise), its wait for a turn included. */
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
  /**
   * GET only: may be written to a connection behind other such reads, before those are answered
   * (TOGETHER): many small reads then take one round trip, not one each. Only for what pveproxy
   * answers itself, never for a path it passes on, to pvedaemon or to another node: before
   * libpve-http-server-perl 6.0.7 it then mixes up the answers, and one guest gets another's.
   */
  together?: boolean;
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

/**
 * Reads under way at a time per host, so that slow ones hold up nothing else. pveproxy serves
 * hundreds of connections in its three workers, but passes most calls on to pvedaemon, whose three
 * workers do one call at a time: two slow reads leave one of those free, for a Start tap. Slow reads
 * that SLOW does not know can fill `other`, and still neither Home nor a write waits for them.
 * Guest agents get one of the slow turns (`agent`): a search goes through many silent ones, and
 * storage pages and backup coverage would wait for each of them.
 */
export const READS = { slow: 2, agent: 1, other: 4, home: 3 };
/**
 * Connections for reads sent together, and how many such reads may be under way on each. pveproxy
 * works through a connection one read at a time, so this asks no more of it at once than
 * `connections` reads do, and each connection holds one turn of `other`. The depth only hides the
 * round trip. It is also how many reads one worker may do before it looks at its other connections,
 * and with 16 Home's reads were seen to wait longer for that.
 */
export const TOGETHER = { connections: 2, depth: 8 };
/** One more than all reads can hold: a write or a probe never waits for a read. */
export const CONNECTIONS = READS.slow + READS.other + READS.home + 1;

/**
 * Reads that wait for something outside Proxmox: a storage (10 s and more when its server is gone),
 * a disk's SMART data, another server on the network, a guest agent (AGENT, 3 s when it is silent).
 */
const SLOW =
  /^nodes\/[^/]+\/(storage(\/[^/]+\/(status|content|import-metadata|identity|file-restore)(\/.+)?)?|disks\/(list|smart)|scan\/.+|apt\/changelog|query-url-metadata|query-oci-repo-tags)$/;
const AGENT = /^nodes\/[^/]+\/qemu\/[^/]+\/agent\//;
/** What Home polls, and what finds out that a host is back. pveproxy answers these itself. */
const HOME = /^(version|cluster\/(resources|tasks)|nodes\/[^/]+\/status)$/;

/** Which limit a read counts towards. */
export function readLane(path: string): keyof typeof READS {
  const bare = path.split("?", 1)[0]!;
  return AGENT.test(bare) ? "agent" : SLOW.test(bare) ? "slow" : HOME.test(bare) ? "home" : "other";
}

/** pveproxy's answer when it cannot connect to the cluster node it passes a request on to. */
export const NODE_AWAY = 595;
/** The node a request is passed on to; null for what every node answers itself (a guest's firewall is a cluster file). */
function targetNode(path: string): string | null {
  const [, node, rest] = /^nodes\/([^/?]+)\/([^?]+)/.exec(path) ?? [];
  return node && !/^(qemu|lxc)\/[^/]+\/firewall(\/|$)/.test(rest!) ? node : null;
}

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

/**
 * The client with a shared read cache in front (one per host, see RequestOptions.maxAgeMs):
 * the alert checker, the overview and the passthrough read cluster/resources, tasks and node
 * status, and share the answer. Every write through it drops the cache.
 */
export function withSharedReads(pve: Pve): Pve {
  const shared = createReadCache((path) => pve.request("GET", path), { ttlMs: SHARED_TTL_MS, maxEntries: SHARED_MAX });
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
  return Object.assign(Object.create(pve) as Pve, { request });
}

/**
 * Turns for reads sent together: those of one connection share one turn of `lane`. `work` is told
 * which connection: the one with the fewest reads, so that a few reads are not all left to one worker.
 */
function sharedTurns(lane: ReturnType<typeof createLimit>, { connections, depth }: typeof TOGETHER) {
  interface Group { connection: number; size: number; turn: Promise<void>; leave: () => void }
  const limit = createLimit(connections * depth);
  const groups: (Group | undefined)[] = Array.from({ length: connections });
  function open(connection: number): Group {
    let leave = () => {};
    const over = new Promise<void>((resolve) => (leave = resolve));
    const turn = new Promise<void>((granted) => void lane(() => (granted(), over)));
    return (groups[connection] = { connection, size: 0, turn, leave });
  }
  return <T>(work: (connection: number) => Promise<T>, signal: AbortSignal): Promise<T> =>
    limit(async () => {
      const sizes = groups.map((g) => g?.size ?? 0);
      const connection = sizes.indexOf(Math.min(...sizes));
      const group = groups[connection] ?? open(connection);
      group.size++;
      let gaveUp = () => {};
      try {
        await Promise.race([group.turn, new Promise<never>((_, reject) => {
          gaveUp = () => reject(signal.reason as Error);
          signal.addEventListener("abort", gaveUp, { once: true });
        })]);
        return await work(group.connection);
      } finally {
        signal.removeEventListener("abort", gaveUp);
        if (--group.size === 0) {
          groups[group.connection] = undefined;
          group.leave();
        }
      }
    }, signal);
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

  const lanes = { slow: createLimit(READS.slow), agent: createLimit(READS.agent), other: createLimit(READS.other), home: createLimit(READS.home) };
  const together = sharedTurns(lanes.other, TOGETHER);
  const connectionOptions = {
    // pveproxy speaks HTTP/1.1 only. With HTTP/2 on offer, undici connects for one queued
    // request at a time until it knows: six reads to a dead host took six connect timeouts.
    allowH2: false,
    keepAliveTimeout: 4000, // pveproxy drops idle connections after 5 s
    connect: tls.undici,
  };
  const dispatcher = new Agent({ ...connectionOptions, connections: CONNECTIONS, pipelining: 1 });
  const togetherDispatchers = Array.from({ length: TOGETHER.connections }, () => new Agent({ ...connectionOptions, connections: 1, pipelining: TOGETHER.depth }));

  /** The last connect failed; cleared by any answer from the host. */
  let down: { error: PveError; at: number } | null = null;
  let probing = false;
  /** Reads not yet on a connection, and their node: a failed connect is their answer too. */
  const waiting = new Map<AbortController, string | null>();
  /**
   * Cluster nodes pveproxy could not connect to. Each try takes it seconds, with a turn held, so
   * reads for such a node fail with the same error for DOWN_WINDOW_MS, and then one asks again.
   */
  const away = new Map<string, { error: PveError; at: number }>();

  async function probe(method: string, path: string, options: RequestOptions): Promise<PveResult> {
    probing = true;
    try {
      return await send(method, path, options);
    } finally {
      probing = false;
    }
  }

  async function request(method: string, path: string, options: RequestOptions = {}): Promise<PveResult> {
    if (method !== "GET" || options.probe) return send(method, path, options);
    if (!down) {
      const gone = away.get(targetNode(path) ?? "");
      if (gone) {
        if (now() - gone.at < DOWN_WINDOW_MS) throw gone.error;
        gone.at = now();
      }
      return send(method, path, options);
    }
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

    const waits = isGet && !options.probe;
    const joins = waits && options.together === true;
    const node = targetNode(path);
    let status = 0;
    let statusText = "";
    let text = "";
    let sent = false;
    const cancel = new AbortController();
    // Runs from here on: the time a read waits for its turn counts.
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(options.timeoutMs ?? (isGet ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS))]);

    /** The error for the caller. A failed connect marks the host as down and fails every waiting read. */
    function failure(e: unknown): unknown {
      if (e instanceof PveError) return e;
      if (cancel.signal.aborted) return cancel.signal.reason;
      const err = e as Error & { cause?: Error & { code?: string } };
      const code = sent ? "no-answer" : "unreachable";
      if (err.name === "TimeoutError" || err.name === "AbortError") return new PveError(504, "Proxmox did not answer in time", undefined, code);
      const detail = err.cause?.code ?? err.cause?.message ?? err.message;
      const error = new PveError(502, `Proxmox is unreachable (${detail})`, undefined, code);
      if (!sent) {
        down = { error, at: now() };
        for (const read of waiting.keys()) read.abort(error);
        waiting.clear();
      }
      return error;
    }

    /** Before the turn passes on, as with a host that is down. */
    function noteNode(node: string): void {
      // Refused at once: pvedaemon on this very node, or a node that is up. Nothing to spare anyone.
      if (status !== NODE_AWAY || /refused/i.test(statusText)) return void away.delete(node);
      const error = pveErrorFrom(status, statusText, undefined);
      away.set(node, { error, at: now() });
      for (const [read, of] of waiting) if (of === node) read.abort(error);
    }

    async function exchange(signal: AbortSignal, via = dispatcher): Promise<void> {
      try {
        const res = await fetch(base + path, {
          method,
          headers,
          body: options.form,
          dispatcher: via.compose((dispatch) => (opts, handler) => {
            // Called when the request is about to be written to a connection.
            const start = handler.onRequestStart;
            handler.onRequestStart = function (controller, context) {
              sent = true;
              waiting.delete(cancel);
              start?.call(this, controller, context);
            };
            // undici sends nothing behind a "blocking" request, which every GET is by default.
            return dispatch(joins ? { ...opts, blocking: false } : opts, handler);
          }),
          redirect: "manual",
          signal,
        });
        down = null;
        status = res.status;
        statusText = res.statusText;
        text = await readBody(res);
        if (node !== null) noteNode(node);
        // The connection is free again a moment after its answer. Without this the next in line does
        // not see that, and opens a new one: two or three round trips more.
        await setImmediate();
      } catch (e) {
        // Before the turn passes on: a host that is down is not asked again by the next in line.
        throw failure(e);
      }
    }

    /**
     * Proxmox goes on with a call whose caller gave up. So a slow read that was sent keeps its turn
     * until the answer, or the full GET time out: else the next would take one more worker there.
     */
    function slowly(): Promise<void> {
      const unsent = new AbortController();
      const gaveUp = new Promise<never>((_, reject) => {
        const leave = () => {
          if (!sent) unsent.abort(signal.reason);
          reject(signal.reason as Error);
        };
        signal.addEventListener("abort", leave, { once: true });
      });
      const turn = () => lanes.slow(() => exchange(AbortSignal.any([unsent.signal, AbortSignal.timeout(GET_TIMEOUT_MS)])), signal);
      return Promise.race([lane === "agent" ? lanes.agent(turn, signal) : turn(), gaveUp]);
    }

    const lane = waits ? readLane(path) : null;
    if (waits) waiting.set(cancel, node);
    try {
      await (joins ? together((i) => exchange(signal, togetherDispatchers[i]), signal) : lane === "slow" || lane === "agent" ? slowly() : lane ? lanes[lane](() => exchange(signal), signal) : exchange(signal));
    } catch (e) {
      throw failure(e);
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
    const total = typeof body.total === "string" && /^\d+$/.test(body.total) ? Number(body.total) : body.total;
    if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) result.total = total;
    return result;
  }

  let ownNode: string | null = null;
  let naming: Promise<string | null> | null = null;
  const localNode = async (): Promise<string | null> => ownNode ?? (naming ??= readName().finally(() => (naming = null)));
  async function readName(): Promise<string | null> {
    try {
      const { data } = await request("GET", "cluster/status");
      const entries = Array.isArray(data) ? data.filter(isRecord) : [];
      const local = entries.find((e) => e.type === "node" && Number(e.local) === 1);
      if (local && typeof local.name === "string") ownNode = local.name;
    } catch {
      // Stay null; the next call tries again.
    }
    return ownNode;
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
    close: async () => void (await Promise.all([dispatcher, ...togetherDispatchers].map((d) => d.close()))),
  };
}
