import type { IncomingMessage } from "node:http";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "./config.ts";
import type { Host, Hosts } from "./hosts.ts";
import { PveError } from "./pve.ts";
import type { AlertsDep } from "./routes/alerts.ts";
import type { AuthStore } from "./auth/store.ts";
import type { Session } from "./session.ts";
import type { AuditNote } from "./activity/middleware.ts";
import type { TempHistory } from "./temp-history.ts";
import type { ActivityLog } from "./activity/log.ts";
import type { StorageForecasts } from "./forecast-service.ts";
import type { AppLock } from "./auth/applock.ts";
import type { BackupCoverage } from "./backup-service.ts";
import type { AgentCall, AgentPrincipal } from "./agents/service.ts";
import type { AgentStore } from "./agents/tokens.ts";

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
  /** The app lock state, shared with the consoles; tests without it get a fresh one. */
  lock?: AppLock;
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
 * The address used for rate limiting. `X-Forwarded-For` is believed only when the peer is
 * loopback (tailscale serve / the Vite dev proxy) or listed in TRUSTED_PROXIES (a reverse
 * proxy on another machine); the last entry is the one that proxy added.
 */
export function clientIp(
  remote: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxies: readonly string[] = [],
): string {
  const peer = remote ?? "unknown";
  const plain = remote?.replace(/^::ffff:/i, "").toLowerCase();
  if (!isLoopback(remote) && !(plain && trustedProxies.includes(plain))) return peer;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return hops.at(-1) ?? peer;
}

type HeaderValue = string | string[] | undefined;

/**
 * DNS-rebinding guard (`APP_ALLOWED_HOSTS`). `Host` must be listed, and so must
 * `X-Forwarded-Host` when it is present: a rebinding page is same-origin with us and could
 * add that header itself, so it can never stand in for `Host`. An entry without a port
 * matches every port. An empty list allows everything.
 */
export function hostAllowed(allowed: readonly string[], host: HeaderValue, forwardedHost?: HeaderValue): boolean {
  if (allowed.length === 0) return true;
  const listed = (value: string) => {
    const name = value.trim().toLowerCase();
    return name !== "" && (allowed.includes(name) || allowed.includes(name.replace(/:\d+$/, "")));
  };
  const hostValue = first(host);
  if (hostValue === undefined || !listed(hostValue)) return false;
  const forwarded = Array.isArray(forwardedHost) ? forwardedHost.join(",") : forwardedHost;
  return forwarded === undefined || forwarded.split(",").every(listed);
}

export function isHttps(req: IncomingMessage | undefined): boolean {
  if (!req) return false;
  if ("encrypted" in req.socket && req.socket.encrypted) return true;
  return first(req.headers["x-forwarded-proto"])?.split(",")[0]?.trim().toLowerCase() === "https";
}

export function fail(c: Ctx, status: number, message: string, errors?: Record<string, string>) {
  return c.json(errors ? { message, errors } : { message }, status as ContentfulStatusCode);
}

export function failFrom(c: Ctx, e: unknown) {
  if (!(e instanceof PveError)) throw e;
  // A 401 here means PVE rejected our API token. Passing it on would look like an expired
  // PocketPVE session to the browser, so it is reported as a gateway problem instead.
  if (e.status === 401) return fail(c, 502, `Proxmox rejected the API token: ${e.message}`);
  return fail(c, e.status, e.message, e.errors);
}

export const NODE_NAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function parseVmid(value: unknown): number | null {
  const s = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  return /^[1-9]\d{2,8}$/.test(s) ? Number(s) : null;
}
