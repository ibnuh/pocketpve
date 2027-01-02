import type { IncomingMessage } from "node:http";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "./config.ts";
import type { Host, Hosts } from "./hosts.ts";
import { PveError } from "./pve.ts";
import { parseVmid } from "./pvepath.ts";
import type { AlertsDep } from "./routes/alerts.ts";
import type { Sessions } from "./auth/sessions.ts";
import type { AuthStore } from "./auth/store.ts";
import type { Session } from "./session.ts";
import type { AuditNote } from "./activity/middleware.ts";
import type { TempHistory } from "./temp-history.ts";
import type { ActivityLog } from "./activity/log.ts";
import type { StorageForecasts } from "./forecast-service.ts";
import type { AppLock } from "./auth/applock.ts";
import type { BackupCoverage } from "./backup-service.ts";
import type { RestoreTests } from "./restore-test-service.ts";
import type { AgentCall, AgentPrincipal } from "./agents/service.ts";
import type { AgentStore } from "./agents/tokens.ts";

/** What the app sends along and a page on another origin cannot (it would need a CORS preflight, which nothing here answers). */
export const CSRF_HEADER = "x-requested-with";
export const CSRF_VALUE = "pocketpve";

export interface Deps {
  config: Config;
  /** The Proxmox hosts; route handlers use the one picked for the request, `c.var.host`. */
  hosts: Hosts;
  vnc: (host: Host, node: string, vmid: number) => Promise<{ id: string; password: string }>;
  distDir: string;
  /** Alerts and Web Push; absent in tests that do not need them. */
  alerts?: AlertsDep;
  /** Passkeys and TOTP (`DATA_DIR/auth.json`); tests without it get an empty in-memory store. */
  auth?: AuthStore;
  /** The activity log (`DATA_DIR/activity.jsonl`); absent when ACTIVITY_LOG=0 and in tests that do not need it. */
  activity?: ActivityLog | null;
  /** Storage fill forecasts (hourly RRD cache); absent in tests that do not need them. */
  forecasts?: StorageForecasts;
  /** Backup coverage (cached per host); absent in tests that do not need it. */
  backups?: BackupCoverage;
  /** "Test this backup" jobs; absent in tests that do not need them. */
  restoreTests?: RestoreTests;
  /** The app lock state, shared with the consoles; tests without it get a fresh one. */
  lock?: AppLock;
  /** Signed-out sessions (`DATA_DIR/sessions.json`), shared with the consoles; tests without it get an empty one. */
  sessions?: Sessions;
  /** Agent API tokens (`DATA_DIR/agents.json`); tests without it get an empty in-memory store. */
  agentStore?: AgentStore;
  /** Sampled temperature history (`DATA_DIR/temps.json`); absent in tests that do not need it. */
  temps?: TempHistory;
}

/**
 * `incoming` is absent when the app is driven through `app.request()` in tests.
 * `host` is set for every authenticated `/api/*` request (X-PocketPVE-Host, else the first host),
 * and `session` is its verified session cookie. `audit` is what a route adds to its activity event.
 */
export type AppEnv = {
  /** `agentCall`: an internal request made as an agent token (an MCP tool, an approved request); never set over HTTP. */
  Bindings: { incoming?: IncomingMessage; agentCall?: AgentCall };
  /** `agent`: the token of a Bearer (or internal) request; such a request has no `session`. */
  Variables: { host: Host; session: Session; audit: AuditNote; agent: AgentPrincipal | undefined };
};
export type Ctx = Context<AppEnv>;

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.replace(/^::ffff:/i, "");
  return a === "::1" || a.startsWith("127.");
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Whether the peer is a proxy whose `X-Forwarded-*` headers are believed: loopback (tailscale
 * serve, the Vite dev proxy) or an address listed in TRUSTED_PROXIES.
 */
export function isTrustedProxy(remote: string | undefined, trustedProxies: readonly string[] = []): boolean {
  if (isLoopback(remote)) return true;
  const plain = remote?.replace(/^::ffff:/i, "").toLowerCase();
  return !!plain && trustedProxies.includes(plain);
}

/** The last entry of a comma-separated forwarding header: the one the nearest proxy added. */
function lastHop(value: string | string[] | undefined): string | undefined {
  return (Array.isArray(value) ? value.join(",") : value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .at(-1);
}

/** The address used for rate limiting. */
export function clientIp(
  remote: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxies: readonly string[] = [],
): string {
  const peer = remote ?? "unknown";
  if (!isTrustedProxy(remote, trustedProxies)) return peer;
  const hop = lastHop(forwardedFor);
  if (!hop) return peer;
  // Some proxies add the client's port, which is new for each connection: kept, every attempt
  // would count as another client.
  return /^\[([^\]]+)\](?::\d+)?$/.exec(hop)?.[1] ?? /^(\d+(?:\.\d+){3}):\d+$/.exec(hop)?.[1] ?? hop;
}

type HeaderValue = string | string[] | undefined;

/**
 * DNS-rebinding guard (`APP_ALLOWED_HOSTS`). `Host` must be listed, and so must
 * `X-Forwarded-Host` when it is present: a rebinding page is same-origin with us and could
 * add that header itself, so it can never stand in for `Host`. An entry without a port
 * matches every port, and one with 443 or 80 also a host sent without a port (browsers leave
 * those out on https and http). An empty list allows everything.
 */
export function hostAllowed(allowed: readonly string[], host: HeaderValue, forwardedHost?: HeaderValue): boolean {
  if (allowed.length === 0) return true;
  const listed = (value: string) => {
    const name = value.trim().toLowerCase();
    return name !== "" && (allowed.includes(name) || allowed.includes(name.replace(/:\d+$/, "")) || allowed.includes(`${name}:443`) || allowed.includes(`${name}:80`));
  };
  const hostValue = first(host);
  if (hostValue === undefined || !listed(hostValue)) return false;
  const forwarded = Array.isArray(forwardedHost) ? forwardedHost.join(",") : forwardedHost;
  return forwarded === undefined || forwarded.split(",").every(listed);
}

/**
 * Whether the request came over HTTPS: a TLS socket, or `X-Forwarded-Proto: https` from a
 * trusted proxy (`isTrustedProxy`; its last entry, the one the nearest proxy set). Anyone
 * else's header is ignored.
 */
export function isHttps(req: IncomingMessage | undefined, trustedProxies: readonly string[] = []): boolean {
  if (!req) return false;
  const socket = req.socket as (IncomingMessage["socket"] & { encrypted?: boolean }) | undefined;
  if (socket?.encrypted) return true;
  if (!isTrustedProxy(socket?.remoteAddress, trustedProxies)) return false;
  return lastHop(req.headers["x-forwarded-proto"])?.toLowerCase() === "https";
}

/**
 * The `X-Forwarded-Host` of a request, lower-cased (its last entry, the one the nearest proxy
 * added), or undefined when there is none or the peer is not a trusted proxy. `req` is absent
 * only when the app is driven through `app.request()` (tests, internal calls): then it is read.
 */
export function forwardedHost(
  headers: { "x-forwarded-host"?: HeaderValue },
  req: IncomingMessage | undefined,
  trustedProxies: readonly string[] = [],
): string | undefined {
  if (req && !isTrustedProxy(req.socket?.remoteAddress, trustedProxies)) return undefined;
  return lastHop(headers["x-forwarded-host"])?.toLowerCase();
}

/** The host the browser asked for: a trusted proxy's `X-Forwarded-Host`, else `Host` (lower-cased). */
export function requestHost(
  headers: { host?: HeaderValue; "x-forwarded-host"?: HeaderValue },
  req: IncomingMessage | undefined,
  trustedProxies: readonly string[] = [],
): string | undefined {
  return forwardedHost(headers, req, trustedProxies) ?? first(headers.host)?.split(",")[0]?.trim().toLowerCase();
}

/** The request's JSON body; undefined when it is not JSON. */
export const jsonBody = (c: Ctx): Promise<unknown> => c.req.json().catch(() => undefined);

export function fail(c: Ctx, status: number, message: string, errors?: Record<string, string>) {
  return c.json(errors ? { message, errors } : { message }, status as ContentfulStatusCode);
}

export function failFrom(c: Ctx, e: unknown) {
  if (!(e instanceof PveError)) throw e;
  // A 401 here means PVE rejected our API token. Passing it on would look like an expired
  // PocketPVE session to the browser, so it is reported as a gateway problem instead.
  if (e.status === 401) return fail(c, 502, `Proxmox rejected the API token: ${e.message}`);
  if (e.code) return c.json({ message: e.message, code: e.code }, e.status as ContentfulStatusCode);
  return fail(c, e.status, e.message, e.errors);
}

export const NODE_NAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** In pvepath.ts, which the browser demo can load too. */
export { parseVmid };
