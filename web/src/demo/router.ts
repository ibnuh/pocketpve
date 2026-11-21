/** A tiny path router for the demo backend. Patterns are `/api/`-relative paths with
 *  `:name` (one segment), `:name(a|b)` (one of these) and `*name` (the rest, slashes
 *  included) placeholders:
 *
 *    r.get("pve/nodes/:node/qemu/:vmid/config", (c) => ...)
 *
 *  Handlers return the response data (PVE's unwrapped `data`), a `Reply` for extra headers
 *  or status, or throw `HttpError` for the API's error shape `{ message, errors? }`. */
import type { DemoHost, DemoState } from "./model.ts";
import type { DemoServer } from "./server.ts";

export class HttpError extends Error {
  status: number;
  errors: Record<string, string> | undefined;
  constructor(status: number, message: string, errors?: Record<string, string>) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

export class Reply {
  readonly data: unknown;
  readonly status: number;
  readonly headers: Record<string, string>;
  /** Raw body instead of JSON (exports). */
  readonly raw: string | undefined;
  constructor(data: unknown, status = 200, headers: Record<string, string> = {}, raw?: string) {
    this.data = data;
    this.status = status;
    this.headers = headers;
    this.raw = raw;
  }
}

export type Body = Record<string, unknown>;

export interface Ctx {
  server: DemoServer;
  state: DemoState;
  /** The host named by `X-PocketPVE-Host` (the first one without it). */
  host: DemoHost;
  method: string;
  /** `/api/`-relative path, decoded per segment. */
  path: string;
  p: Record<string, string>;
  q: URLSearchParams;
  body: Body;
  now: number;
}

export type Handler = (c: Ctx) => unknown;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    this.routes.push({ method, parts: pattern.split("/"), handler });
    return this;
  }
  get(pattern: string, h: Handler): this {
    return this.add("GET", pattern, h);
  }
  post(pattern: string, h: Handler): this {
    return this.add("POST", pattern, h);
  }
  put(pattern: string, h: Handler): this {
    return this.add("PUT", pattern, h);
  }
  del(pattern: string, h: Handler): this {
    return this.add("DELETE", pattern, h);
  }

  /** The first route that matches, in registration order. `segments` are decoded. */
  match(method: string, segments: string[]): { handler: Handler; p: Record<string, string> } | undefined {
    outer: for (const r of this.routes) {
      if (r.method !== method) continue;
      const p: Record<string, string> = {};
      for (let i = 0; i < r.parts.length; i++) {
        const part = r.parts[i]!;
        if (part.startsWith("*")) {
          if (i >= segments.length) continue outer;
          p[part.slice(1)] = segments.slice(i).join("/");
          return { handler: r.handler, p };
        }
        const seg = segments[i];
        if (seg === undefined) continue outer;
        if (part.startsWith(":")) {
          // ":type(qemu|lxc)" matches only the listed values.
          const m = /^:(\w+)\((.+)\)$/.exec(part);
          if (m) {
            if (!m[2]!.split("|").includes(seg)) continue outer;
            p[m[1]!] = seg;
          } else p[part.slice(1)] = seg;
        } else if (part !== seg) continue outer;
      }
      if (segments.length !== r.parts.length) continue;
      return { handler: r.handler, p };
    }
    return undefined;
  }
}

/** Body values arrive as JSON; PVE takes them as form strings. */
export const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));
export const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
export const bool = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";
