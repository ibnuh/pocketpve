/** The demo's backend, in the browser: answers what lib/api.ts would send to the PocketPVE
 *  server (docs/app-api.md) from a simulated, stateful world, with realistic latency and the
 *  same error shapes. Loaded only by the demo build (`import.meta.env.VITE_DEMO`).
 *
 *  - State lives in IndexedDB (memory as a fallback) and is written before a write answers,
 *    so a reload right after an action keeps it.
 *  - Tasks advance lazily from the wall clock on every request: no timers, and a reload half
 *    way through a task still finishes it.
 *  - Nothing here touches the network. */
import { openStore, memoryStore } from "./db.ts";
import type { StateStore } from "./db.ts";
import type { DemoHost, DemoState, DemoTask, Effect } from "./model.ts";
import { SCHEMA } from "./model.ts";
import { HttpError, Reply, Router } from "./router.ts";
import type { Body, Ctx } from "./router.ts";
import { seedState } from "./seed.ts";
import { applyEffect } from "./effects.ts";
import { recordWrite } from "./activity.ts";
import { registerCtUpdates } from "./ct-updates.ts";
import { registerCore, wakeHosts } from "./routes-core.ts";
import { registerGuest } from "./routes-guest.ts";
import { registerExtras } from "./routes-extras.ts";

export interface ServerOptions {
  store?: StateStore;
  now?: () => number;
  /** Milliseconds to wait before answering (default: 100–400 ms, quicker for polls). */
  latency?: (method: string, path: string) => number;
  random?: () => number;
}

const HOST_HEADER = "x-pocketpve-host";

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  const h = init?.headers;
  if (!h) return undefined;
  if (h instanceof Headers) return h.get(name) ?? undefined;
  if (Array.isArray(h)) return h.find(([k]) => k.toLowerCase() === name)?.[1];
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === name) return v;
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DemoServer {
  readonly router = new Router();
  state!: DemoState;
  readonly now: () => number;
  readonly random: () => number;
  private latency: (method: string, path: string) => number;
  private store: StateStore | undefined;
  private storePromise: Promise<StateStore> | undefined;
  private ready: Promise<void> | undefined;
  /** Serialises requests, like one server process: state changes never interleave. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: ServerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.latency =
      opts.latency ??
      ((method, path) => {
        // web/scripts/layout-shift.mjs decides itself how slow each answer is.
        const bench = (globalThis as { __DEMO_LATENCY__?: (method: string, path: string) => number }).__DEMO_LATENCY__;
        if (bench) return bench(method, path);
        const r = this.random();
        // Just enough to feel like a network (a write still shows its spinner); more only
        // made every screen wait.
        return method === "GET" ? 10 + r * 30 : 80 + r * 80;
      });
    this.store = opts.store;
    registerCore(this.router);
    registerCtUpdates(this.router);
    registerGuest(this.router);
    registerExtras(this.router);
  }

  get storageKind(): string {
    return this.store?.kind ?? "memory";
  }

  private async getStore(): Promise<StateStore> {
    if (this.store) return this.store;
    this.storePromise ??= openStore().catch(() => memoryStore());
    this.store = await this.storePromise;
    return this.store;
  }

  /** Loads the stored world, or seeds a new one. */
  init(): Promise<void> {
    this.ready ??= (async () => {
      const store = await this.getStore();
      const saved = (await store.load().catch(() => undefined)) as DemoState | undefined;
      if (saved && typeof saved === "object" && saved.schema === SCHEMA && Array.isArray(saved.hosts)) this.state = saved;
      else {
        this.state = seedState(this.now(), this.random);
        await store.save(this.state);
      }
    })();
    return this.ready;
  }

  /** Back to the first visit: a fresh world, stored. */
  async reset(): Promise<void> {
    await this.init();
    this.state = seedState(this.now(), this.random);
    const store = await this.getStore();
    await store.clear();
    await store.save(this.state);
  }

  async persist(): Promise<void> {
    const store = await this.getStore();
    await store.save(this.state);
  }

  // --- hosts ------------------------------------------------------------------------------

  hostById(id: string | undefined | null): DemoHost {
    const hosts = this.state.hosts;
    if (!id) return hosts[0]!;
    const h = hosts.find((x) => x.id === id);
    if (!h) throw new HttpError(400, `Unknown Proxmox host '${id}'`);
    return h;
  }

  // --- tasks ------------------------------------------------------------------------------

  /** Starts a task and answers its UPID. */
  startTask(
    host: DemoHost,
    t: { node: string; type: string; id?: string | number; duration?: number; log?: string[]; effect?: Effect; exit?: string; user?: string },
  ): string {
    const start = this.now();
    host.pid = (host.pid + 1 + Math.floor(this.random() * 40)) % 0xfffff;
    const hex = (n: number, w = 8) => n.toString(16).toUpperCase().padStart(w, "0");
    const id = t.id === undefined ? "" : String(t.id);
    const user = t.user ?? "root@pam!pocketpve";
    const upid = `UPID:${t.node}:${hex(host.pid)}:${hex(Math.floor(start / 10) % 0xffffffff)}:${hex(Math.floor(start / 1000))}:${t.type}:${id}:${user}:`;
    const task: DemoTask = {
      upid,
      node: t.node,
      type: t.type,
      id,
      user,
      start,
      duration: t.duration ?? 2000 + Math.floor(this.random() * 2000),
      log: t.log ?? [],
      ...(t.effect ? { effect: t.effect } : {}),
      ...(t.exit ? { exit: t.exit } : {}),
    };
    host.tasks.unshift(task);
    if (host.tasks.length > 400) host.tasks.length = 400;
    return upid;
  }

  findTask(host: DemoHost, upid: string): DemoTask {
    const t = host.tasks.find((x) => x.upid === upid);
    if (!t) throw new HttpError(500, `unable to open file - No such file or directory`);
    return t;
  }

  /** Finishes every task whose time has come. True when anything changed. */
  advance(now = this.now()): boolean {
    let changed = false;
    for (const host of this.state.hosts) {
      // Oldest first, so effects apply in the order they were started.
      for (const t of [...host.tasks].reverse()) {
        if (t.status !== undefined || t.start + t.duration > now) continue;
        this.finishTask(host, t, t.start + t.duration);
        changed = true;
      }
    }
    return changed;
  }

  finishTask(host: DemoHost, t: DemoTask, at: number, exit?: string): void {
    let status = exit ?? t.exit ?? "OK";
    if (status === "OK" && t.effect) {
      try {
        applyEffect(this, host, t.effect, at);
      } catch (e) {
        status = e instanceof Error ? e.message : "task failed";
      }
    }
    t.status = status;
    t.end = at;
    t.log.push(status === "OK" ? "TASK OK" : /^WARNINGS/.test(status) ? `TASK ${status}` : `TASK ERROR: ${status}`);
  }

  // --- requests ---------------------------------------------------------------------------

  /** One API call, as `fetch` would answer it. */
  async fetch(url: string, init?: RequestInit): Promise<Response> {
    // The "network" time runs in parallel; the handling itself is one at a time.
    const wait = this.latency((init?.method ?? "GET").toUpperCase(), url);
    if (wait > 0) await sleep(wait);
    if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const run = this.queue.then(() => this.handle(url, init));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async handle(url: string, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const u = new URL(url, "http://demo.invalid");
    await this.init();

    let body: Body = {};
    if (typeof init?.body === "string" && init.body) {
      try {
        const parsed: unknown = JSON.parse(init.body);
        if (parsed && typeof parsed === "object") body = parsed as Body;
      } catch {
        return json({ message: "Invalid JSON body" }, 400);
      }
    }
    // DELETE parameters travel in the query string, as PVE wants them.
    if (method === "DELETE") for (const [k, v] of u.searchParams) body[k] ??= v;

    if (!u.pathname.startsWith("/api/")) return json({ message: "Not found" }, 404);
    const rel = u.pathname.slice("/api/".length);
    const segments = rel.split("/").map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    const path = segments.join("/");

    const now = this.now();
    let changed = wakeHosts(this, now);
    if (this.advance(now)) changed = true;
    let status = 200;
    let data: unknown;
    let headers: Record<string, string> = {};
    let raw: string | undefined;
    let host: DemoHost | undefined;
    try {
      host = this.hostById(headerOf(init, HOST_HEADER));
      const m = this.router.match(method, segments);
      if (!m) {
        if (method === "GET") {
          // Rare screens the demo does not simulate: empty, never an error.
          console.warn(`[demo] no mock for GET /api/${path}`);
          data = [];
        } else throw new HttpError(501, "This action is not available in the demo");
      } else {
        if (path.startsWith("pve/") && !host.online) throw new HttpError(502, `Cannot reach ${host.name}: connect EHOSTUNREACH ${new URL(host.url).hostname}:8006`);
        const ctx: Ctx = { server: this, state: this.state, host, method, path, p: m.p, q: u.searchParams, body, now };
        const result = await m.handler(ctx);
        if (result instanceof Reply) {
          data = result.data;
          status = result.status;
          headers = result.headers;
          raw = result.raw;
        } else data = result;
      }
      if (method !== "GET") {
        changed = true;
        if (path.startsWith("pve/")) recordWrite(this, host, method, path, body, status, data, undefined);
      }
    } catch (e) {
      if (!(e instanceof HttpError)) {
        console.error("[demo]", e);
        e = new HttpError(500, e instanceof Error ? e.message : "Internal error");
      }
      const err = e as HttpError;
      if (method !== "GET" && host && path.startsWith("pve/")) {
        recordWrite(this, host, method, path, body, err.status, undefined, err.message);
        changed = true;
      }
      status = err.status;
      data = { message: err.message, ...(err.errors ? { errors: err.errors } : {}), ...(host && !host.online && err.status === 502 ? { code: "unreachable" } : {}) };
    }
    if (changed) await this.persist();
    if (raw !== undefined) return new Response(raw, { status, headers });
    return json(data, status, headers);
  }
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = data === undefined ? "" : JSON.stringify(data);
  return new Response(status === 204 ? null : text, { status, headers: { "Content-Type": "application/json", ...headers } });
}

let shared: DemoServer | undefined;

/** The demo's single server instance. */
export function demoServer(): DemoServer {
  shared ??= new DemoServer();
  return shared;
}

/** `fetch` for lib/api.ts in the demo build. */
export function demoFetch(url: string, init?: RequestInit): Promise<Response> {
  return demoServer().fetch(url, init);
}
