/**
 * Agent access: who an agent token is, what it may reach, and the approvals it waits for.
 *
 * One path for everything an agent does. A REST call with `Authorization: Bearer ppa_…`, an
 * MCP tool and an approved request all go through the same Hono app, the same middlewares and
 * the same passthrough guards: MCP tools and approved requests are re-dispatched into the app
 * (`dispatch`) with the token carried in an env binding (`agentCall`), which no HTTP client
 * can set. The order is always scope -> route and host limits -> guest limits -> Proxmox
 * guards -> approval; nothing is held for approval that would be refused anyway.
 */
import type { MiddlewareHandler } from "hono";
import type { Activity } from "../activity/log.ts";
import { ownerRefusal } from "../auth/oidc.ts";
import { summarise, type PveDescription } from "../activity/describe.ts";
import { asUpid } from "../activity/redact.ts";
import { foreignDiskRefusal } from "../diskguard.ts";
import { affinityRefusal } from "../haguard.ts";
import type { ActivityInput } from "../activity/types.ts";
import type { Config } from "../config.ts";
import type { Host, Hosts } from "../hosts.ts";
import { HOST_HEADER } from "../hosts.ts";
import type { AppEnv, Ctx } from "../http.ts";
import { clientIp, fail } from "../http.ts";
import {
  Approvals,
  MAX_SHOWN_PARAMS,
  MAX_SHOWN_PATH,
  MAX_SHOWN_VALUES,
  publicApproval,
  shownParams,
  tooLongToShow,
  type Approval,
  type StoredRequest,
} from "./approvals.ts";
import {
  actionPolicy,
  agentAction,
  alertGuest,
  filterListing,
  guestOrTaskAlert,
  guestTargets,
  hostScriptRefusal,
  isReadPath,
  needsApproval,
  pveForbidden,
  rowAllowed,
  scopeAllows,
  vzdumpRefusal,
  type GuestCheck,
  type Scope,
} from "./policy.ts";
import type { AgentStore, AgentToken } from "./tokens.ts";

/** The token behind a request. */
export interface AgentPrincipal {
  token: AgentToken;
  ip: string;
  /** Set on the internal request that runs an approved request. */
  approvalId?: string;
  /** An MCP tool's call or an approved request: already counted against the rate limit. */
  internal: boolean;
}

/** The env binding for an internal request (never settable over HTTP). */
export interface AgentCall {
  tokenId: string;
  ip: string;
  approvalId?: string;
}

export type Dispatch = (req: Request, env: { agentCall: AgentCall }) => Response | Promise<Response>;

export interface PushNote {
  title: string;
  body: string;
  url: string;
}

export interface AgentsDeps {
  store: AgentStore;
  hosts: Hosts;
  config: Config;
  activity?: Activity | null | undefined;
  /** Push (and any other notification channel) to the owner. */
  notify?: ((note: PushNote) => void) | undefined;
  now?: () => number;
  /** Guests of a host that are temporary copies made by a backup test. */
  temporary?: ((hostId: string) => readonly number[]) | undefined;
}

/** Internal requests are addressed here; the host-name guard skips them (they never left the process). */
export const INTERNAL_ORIGIN = "http://pocketpve.internal";
const RATE_WINDOW_MS = 60_000;
const SWEEP_MS = 15_000;

interface RouteRule {
  method: string;
  re: RegExp;
  scope: Scope;
  /** Spans every host: only for tokens without a host limit. */
  allHosts?: boolean;
  /** Spans every guest: only for tokens without a guest limit. */
  allGuests?: boolean;
  /** Where the host to check comes from (default: the request's X-PocketPVE-Host). */
  host?: "path" | "alert" | "none";
  /** A write held for approval like a Proxmox one (activity action name). */
  action?: (path: string) => string;
}

const alertAction = (path: string) => `alert.${path.slice(path.lastIndexOf("/") + 1)}`;

/**
 * Every route a token can reach (default deny: a route added to the app later is closed to
 * tokens until it is listed here). The Proxmox passthrough is checked per call in addition.
 */
const ROUTES: RouteRule[] = [
  { method: "GET", re: /^\/api\/agent\/(me|approvals(\/[A-Za-z0-9_-]{1,64})?)$/, scope: "read", host: "none" },
  // GET and DELETE only to be told 405 (the endpoint is stateless, POST only).
  ...["POST", "GET", "DELETE"].map((method): RouteRule => ({ method, re: /^\/api\/mcp\/?$/, scope: "read", host: "none" })),
  { method: "GET", re: /^\/api\/overview$/, scope: "read", allHosts: true, allGuests: true, host: "none" },
  { method: "GET", re: /^\/api\/forecast\/storage$/, scope: "read" },
  { method: "GET", re: /^\/api\/host\/(sensors|reboot-required)$/, scope: "read" },
  { method: "GET", re: /^\/api\/alerts\/?$/, scope: "read", host: "none" },
  { method: "POST", re: /^\/api\/alerts\/(ack|unack|snooze|unsnooze)$/, scope: "operate", host: "alert", action: alertAction },
  { method: "POST", re: /^\/api\/alerts\/dismiss$/, scope: "admin", host: "alert", action: alertAction },
  // Every host's and guest's events, and the owner's sign-ins: only for an unlimited token.
  { method: "GET", re: /^\/api\/activity\/?$/, scope: "admin", allHosts: true, allGuests: true, host: "none" },
  { method: "GET", re: /^\/api\/hosts\/[^/]+\/status$/, scope: "read", host: "path" },
  { method: "POST", re: /^\/api\/hosts\/[^/]+\/wake$/, scope: "admin", allGuests: true, host: "path", action: () => "wol.send" },
  ...["GET", "POST", "PUT", "DELETE"].map((method): RouteRule => ({ method, re: /^\/api\/pve\/./, scope: "read" })),
];

export function routeRule(method: string, path: string): RouteRule | null {
  return ROUTES.find((r) => r.method === method && r.re.test(path)) ?? null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A request body's fields, for the owner to read; nothing when it is not a JSON object. */
function jsonObject(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
}

/** The phrase for a request: "reboot CT 112 jellyfin on proxmox". */
export function actionPhrase(e: Omit<ActivityInput, "ok" | "kind"> & { kind?: ActivityInput["kind"] }, fallback: string): string {
  const text = summarise({ id: 0, ts: 0, kind: e.kind ?? "config", ok: false, ...e });
  return text.startsWith("Could not ") ? text.slice("Could not ".length) : fallback;
}

export const hostRefusal = (id: string) => `This token may not use host "${id}"`;

/** The path of a request target as its reader should see it: an agent may percent-encode every letter. */
function readablePath(target: string): string {
  const path = target.replace(/\?.*$/, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function createAgents(deps: AgentsDeps) {
  const { store, hosts, config } = deps;
  const now = deps.now ?? Date.now;
  store.ownerAllowed = (owner) => ownerRefusal(config.oidc, owner) === null;
  const approvals = new Approvals(now);
  const calls = new Map<string, number[]>();
  let dispatch: Dispatch | null = null;
  let sweeper: NodeJS.Timeout | null = null;

  const hostById = (id: string) => hosts.list.find((h) => h.id === id);
  const record = (input: ActivityInput) => {
    try {
      deps.activity?.record(input);
    } catch {
      /* the log never breaks a request */
    }
  };

  // Every status change of an approval goes to the activity log; a new one is pushed.
  approvals.onChange((a) => {
    const at = { host: a.hostId, hostName: a.hostName, ...(a.node ? { node: a.node } : {}), ...(a.guest ? { guest: a.guest } : {}) };
    const fields = { approval: a.id, request: a.action, agent: a.tokenName };
    if (a.status === "pending") {
      record({ kind: "agent", action: "approval.request", ok: true, ...at, agent: a.tokenName, device: "Agent", fields });
      deps.notify?.({ title: "Approval needed", body: `Agent '${a.tokenName}' wants to ${a.summary}`, url: `/approvals?id=${a.id}` });
    } else if (a.status === "expired" || a.status === "cancelled") {
      record({ kind: "agent", action: `approval.${a.status === "expired" ? "expire" : "cancel"}`, ok: false, ...at, agent: a.tokenName, fields });
    } else if (a.status === "failed") {
      record({ kind: "agent", action: "approval.failed", ok: false, ...at, agent: a.tokenName, fields, ...(a.result?.message ? { error: a.result.message.slice(0, 200) } : {}) });
    }
  });

  /** Seconds until the token may call again, or 0 (and the call is counted). */
  function rateLimit(t: AgentToken): number {
    const at = now();
    const list = (calls.get(t.id) ?? []).filter((x) => at - x < RATE_WINDOW_MS);
    if (list.length >= t.ratePerMin) {
      calls.set(t.id, list);
      return Math.max(1, Math.ceil((list[0]! + RATE_WINDOW_MS - at) / 1000));
    }
    list.push(at);
    calls.set(t.id, list);
    return 0;
  }

  const agentOf = (c: Ctx) => c.get("agent") as AgentPrincipal | undefined;

  /**
   * Bearer authentication; mounted before the CSRF check, which an agent request skips.
   * A request that carries `Authorization: Bearer` is a token request and nothing else: a bad
   * token is 401 even when a valid session cookie came along.
   */
  const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
    const call = c.env?.agentCall;
    const header = c.req.header("authorization");
    const bearer = header !== undefined && /^bearer\s/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : null;
    if (!call && bearer === null) return next();
    let principal: AgentPrincipal;
    if (call) {
      const token = store.live(call.tokenId, now());
      if (!token) return fail(c, 401, "This agent token was revoked or has expired");
      principal = { token, ip: call.ip, internal: true, ...(call.approvalId ? { approvalId: call.approvalId } : {}) };
    } else {
      const token = store.verify(bearer ?? "", now());
      if (!token) return fail(c, 401, "Invalid, revoked or expired agent token");
      const ip = clientIp(c.env?.incoming?.socket.remoteAddress, c.env?.incoming?.headers["x-forwarded-for"], config.trustedProxies);
      const retry = rateLimit(token);
      if (retry) {
        c.header("Retry-After", String(retry));
        return fail(c, 429, `Rate limit of ${token.ratePerMin} requests a minute reached`);
      }
      store.touch(token, ip, now());
      principal = { token, ip, internal: false };
    }
    const rule = routeRule(c.req.method, c.req.path);
    if (!rule) return fail(c, 403, "This route is not available to agent tokens");
    if (!scopeAllows(principal.token.scope, rule.scope)) return fail(c, 403, `This needs a token with the ${rule.scope} scope`);
    if (rule.allHosts && principal.token.hosts) return fail(c, 403, "This spans every host; the token is limited to some hosts");
    if (rule.allGuests && principal.token.guests) return fail(c, 403, "This spans every guest; the token is limited to some guests");
    c.set("agent", principal);
    await next();
  };

  const hostAllowed = (t: AgentToken, id: string) => t.hosts === null || t.hosts.includes(id);

  /** The guests' tags on a host, for tag limits (from the shared read cache). */
  async function guestTags(host: Host): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    try {
      const data = (await host.pve.request("GET", "cluster/resources", { maxAgeMs: 5000 })).data;
      if (Array.isArray(data))
        for (const r of data) if (isRecord(r) && typeof r.vmid === "number") out.set(r.vmid, typeof r.tags === "string" ? r.tags : "");
    } catch {
      /* no tags known: only listed ids pass */
    }
    return out;
  }

  /** A check for "is this guest inside the token's limit" on one host. */
  async function guestCheck(t: AgentToken, host: Host): Promise<GuestCheck> {
    const limit = t.guests;
    if (!limit) return () => true;
    const tags = limit.tags.length ? await guestTags(host) : new Map<number, string>();
    // A backup test's copy may get a listed id, and has its original's tags at first: it is
    // still another guest's data.
    return (vmid, rowTags) => !deps.temporary?.(host.id).includes(vmid) && rowAllowed(limit, vmid, rowTags ?? tags.get(vmid));
  }

  /** Approves: runs the stored request once, as the token that asked, through every guard again. */
  async function run(a: Approval): Promise<void> {
    const r = a.request;
    try {
      if (!dispatch) throw new Error("not ready");
      const req = new Request(`${INTERNAL_ORIGIN}${r.target}`, {
        method: r.method,
        headers: { [HOST_HEADER]: r.hostId, ...(r.body ? { "content-type": "application/json" } : {}) },
        ...(r.body && r.method !== "GET" ? { body: r.body } : {}),
      });
      const res = await dispatch(req, { agentCall: { tokenId: a.tokenId, ip: "approval", approvalId: a.id } });
      const data = (await res.json().catch(() => null)) as unknown;
      const upid = asUpid(data);
      const message = isRecord(data) && typeof data.message === "string" ? data.message : undefined;
      approvals.finish(a.id, {
        status: res.status,
        ...(upid ? { upid } : res.ok && data !== null ? { data } : {}),
        ...(message && !res.ok ? { message } : {}),
      });
    } catch (e) {
      approvals.finish(a.id, { status: 500, message: (e as Error).message });
    }
  }

  /** Holds a request for the owner: 202 `{ approvalId, status: "pending" }`. */
  function hold(c: Ctx, p: AgentPrincipal, info: { action: string; host: Host; request: StoredRequest; described?: PveDescription; params: Record<string, unknown> }) {
    const { action, host, request, described } = info;
    const path = readablePath(request.target);
    if (tooLongToShow(info.params, path))
      return fail(c, 413, `Too long to be approved: send less (at most ${MAX_SHOWN_PARAMS} parameters, ${MAX_SHOWN_VALUES} characters of them and ${MAX_SHOWN_PATH} of path)`);
    const summary = actionPhrase(
      { action, host: host.id, hostName: host.name, ...(described?.node ? { node: described.node } : {}), ...(described?.guest ? { guest: described.guest } : {}), ...(described?.fields ? { fields: described.fields } : {}), method: request.method, path },
      `${request.method} ${path} on ${host.name}`,
    );
    const made = approvals.create({
      tokenId: p.token.id,
      tokenName: p.token.name,
      hostId: host.id,
      hostName: host.name,
      action,
      summary,
      ...(described?.guest ? { guest: described.guest } : {}),
      ...(described?.node ? { node: described.node } : {}),
      paramKeys: Object.keys(info.params),
      params: shownParams(info.params),
      method: request.method,
      path,
      request,
      timeoutMin: p.token.approvalTimeoutMin,
    });
    if ("error" in made) return fail(c, 429, made.error);
    return c.json(
      {
        approvalId: made.id,
        status: "pending",
        expiresAt: made.expiresAt,
        message: `Waiting for the owner to approve: ${summary}. Poll GET /api/agent/approvals/${made.id}.`,
      },
      202,
    );
  }

  /**
   * A request body can be held open for minutes after the token was checked, so it is checked
   * again right before a write is held or sent on: revoked, expired, or no longer wide enough
   * (route, host, and the action's scope). Null = carry on.
   */
  function lapsed(c: Ctx, p: AgentPrincipal, hostId: string | undefined, action?: string) {
    const t = store.live(p.token.id, now());
    if (!t) return fail(c, 401, "This agent token was revoked or has expired");
    p.token = t;
    const rule = routeRule(c.req.method, c.req.path);
    const allowed =
      rule &&
      scopeAllows(t.scope, rule.scope) &&
      (!action || scopeAllows(t.scope, actionPolicy(action).scope)) &&
      !(rule.allHosts && t.hosts) &&
      !(rule.allGuests && t.guests) &&
      !(rule.host === "alert" && t.guests) &&
      (hostId === undefined || hostAllowed(t, hostId));
    return allowed ? null : fail(c, 403, "This token may no longer do this");
  }

  /** For an approved run: the stored request must be exactly this one, and run once. */
  function consumeOrRefuse(c: Ctx, p: AgentPrincipal, request: StoredRequest) {
    if (!p.approvalId) return null;
    return approvals.consume(p.approvalId, request) ? null : fail(c, 409, "This approval was already used, or does not match the request");
  }

  /**
   * After the host is picked: host limits for every route, and the approval step for the
   * writes outside the passthrough (alert actions, Wake-on-LAN). Also filters `GET /api/alerts`.
   */
  const hostGate: MiddlewareHandler<AppEnv> = async (c, next) => {
    const p = agentOf(c);
    if (!p) return next();
    const rule = routeRule(c.req.method, c.req.path);
    if (!rule) return fail(c, 403, "This route is not available to agent tokens");
    const t = p.token;
    let host: Host | undefined = c.var.host;
    let bodyText = "";
    if (rule.host === "path") {
      let id: string;
      try {
        id = decodeURIComponent(c.req.path.split("/")[3] ?? "");
      } catch {
        return fail(c, 400, "Bad path encoding");
      }
      // Before asking whether it exists: a limited token does not learn which hosts there are.
      if (!hostAllowed(t, id)) return fail(c, 403, hostRefusal(id));
      host = hostById(id);
    } else if (rule.host === "alert") {
      bodyText = await c.req.text();
      let id = "";
      try {
        const b = JSON.parse(bodyText) as unknown;
        if (isRecord(b) && typeof b.id === "string") id = b.id;
      } catch {
        /* the route answers 400 */
      }
      host = hosts.list.find((h) => id.startsWith(`${h.id}/`));
      const named = id.split("/", 1)[0]!;
      if (!hostAllowed(t, named)) return fail(c, 403, hostRefusal(named));
      // Which guest an alert is about is not known here: a guest-limited token leaves alerts alone.
      if (t.guests) return fail(c, 403, "A token limited to some guests cannot act on alerts");
    } else if (rule.host !== "none") {
      if (!hostAllowed(t, c.var.host.id)) return fail(c, 403, `${hostRefusal(c.var.host.id)}; name an allowed one in X-PocketPVE-Host`);
    }

    if (rule.action && host) {
      const action = rule.action(c.req.path);
      const { scope } = actionPolicy(action);
      if (!scopeAllows(t.scope, scope)) return fail(c, 403, `This needs a token with the ${scope} scope`);
      if (rule.host === "path") bodyText = await c.req.text();
      const gone = lapsed(c, p, host.id, action);
      if (gone) return gone;
      const target = new URL(c.req.url).pathname + new URL(c.req.url).search;
      const request: StoredRequest = { method: c.req.method, target, body: bodyText, hostId: c.var.host.id };
      const refused = consumeOrRefuse(c, p, request);
      if (refused) return refused;
      if (!p.approvalId && needsApproval(p.token.approval, action)) return hold(c, p, { action, host, request, params: jsonObject(bodyText) });
    }

    await next();

    // Alerts span every host and guest: a limited token sees its hosts' alerts only, and of
    // those about a guest (stopped, no backup, a failed task), only its guests'.
    if (c.req.method === "GET" && /^\/api\/alerts\/?$/.test(c.req.path) && (t.hosts || t.guests) && c.res.ok) {
      const data = (await c.res.clone().json().catch(() => null)) as Record<string, unknown> | null;
      if (data) {
        const checks = new Map<string, GuestCheck>();
        for (const h of hosts.list) if (hostAllowed(t, h.id)) checks.set(h.id, await guestCheck(t, h));
        const visible = (a: Record<string, unknown>) => {
          const check = checks.get(String(a.host));
          if (!check) return false;
          const linked = /\/guests\/(?:qemu|lxc)\/(\d+)/.exec(String(a.url ?? ""));
          const guest = alertGuest(a.id) ?? (linked ? Number(linked[1]) : null);
          // A guest-limited token does not see a guest or task alert whose guest cannot be told.
          if (guest === null) return !t.guests || !guestOrTaskAlert(a.id);
          return check(guest);
        };
        const mine = (list: unknown) => (Array.isArray(list) ? list.filter((a) => isRecord(a) && visible(a)) : list);
        const out: Record<string, unknown> = { ...data };
        for (const k of ["open", "acknowledged", "snoozed", "recent"]) out[k] = mine(data[k]);
        // What sums up the lists is worked out again from what is left of them, so that it
        // says nothing about other hosts, or about other guests' alerts.
        if (Array.isArray(data.hosts)) {
          const open = Array.isArray(out.open) ? (out.open as Record<string, unknown>[]) : [];
          const mineHosts = data.hosts.filter((h): h is Record<string, unknown> => isRecord(h) && hostAllowed(t, String(h.id)));
          out.hosts = mineHosts.map((h) => {
            const alerts = open.filter((a) => a.host === h.id);
            return { ...h, open: alerts.length, critical: alerts.filter((a) => a.severity === "critical").length };
          });
          const times = mineHosts.map((h) => h.checkedAt).filter((x): x is number => typeof x === "number");
          out.checkedAt = times.length ? Math.min(...times) : null;
          out.pveReachable = mineHosts.every((h) => h.reachable !== false);
        }
        c.res = new Response(JSON.stringify(out), { status: c.res.status, headers: c.res.headers });
      }
    }
  };

  /** The passthrough, before its guards: forbidden paths, scope, guest limits. Null = carry on. */
  async function checkPve(c: Ctx, p: AgentPrincipal, method: string, segments: string[], params: Record<string, string>, action: string | null): Promise<string | null> {
    const t = p.token;
    const forbidden = pveForbidden(segments) ?? hostScriptRefusal(method, segments, params);
    if (forbidden) return forbidden;
    if (method === "GET") {
      if (t.scope !== "admin" && !isReadPath(segments)) return "Reading this Proxmox path needs a token with the admin scope";
    } else {
      if (segments[0]?.toLowerCase() === "nodes" && segments[2]?.toLowerCase() === "vzdump") {
        const refusal = vzdumpRefusal(params, t.scope);
        if (refusal) return refusal;
      }
      const asked = action ?? "pve.write";
      const real = agentAction(asked, params);
      const { scope } = actionPolicy(real);
      if (!scopeAllows(t.scope, scope))
        return real === asked
          ? `This needs a token with the ${scope} scope`
          : `Stopping a guest by force (forceStop, or a timeout under 60 seconds) needs a token with the ${scope} scope`;
    }
    if (t.guests) {
      const targets = guestTargets(method, segments, params);
      if (targets.kind === "unknown") return "This token is limited to some guests, and this request does not name only those";
      if (targets.kind === "guests") {
        const allowed = await guestCheck(t, c.var.host);
        const outside = targets.vmids.find((id) => !Number.isFinite(id) || !allowed(id));
        if (outside !== undefined) return `This token may not use guest ${Number.isFinite(outside) ? outside : "(unknown)"}`;
        if (method !== "GET")
          return (
            (await foreignDiskRefusal(c.var.host.pve, allowed, method, segments, params)) ??
            affinityRefusal(c.var.host.pve, allowed, method, segments, params, "outside this token's guests")
          );
      }
    }
    return null;
  }

  /** The guest's real type and name for the owner's notification (a vzdump is always described as qemu). */
  async function named(host: Host, d: PveDescription): Promise<PveDescription> {
    if (!d.guest) return d;
    try {
      const data = (await host.pve.request("GET", "cluster/resources", { maxAgeMs: 5000 })).data;
      const row = Array.isArray(data) ? data.find((r) => isRecord(r) && r.vmid === d.guest!.vmid && (r.type === "qemu" || r.type === "lxc")) : undefined;
      if (isRecord(row)) return { ...d, guest: { type: row.type as "qemu" | "lxc", vmid: d.guest.vmid, ...(typeof row.name === "string" ? { name: row.name.slice(0, 64) } : {}) } };
    } catch {
      /* the id alone will do */
    }
    return d;
  }

  /**
   * The passthrough, after its guards and last before the write: the token is checked again, an
   * approved run is matched and consumed, a risky one is held.
   */
  async function holdPve(c: Ctx, p: AgentPrincipal, info: { method: string; target: string; body: string; described: PveDescription; params: Record<string, string> }) {
    const request: StoredRequest = { method: info.method, target: info.target, body: info.body, hostId: c.var.host.id };
    // Judged, and shown to the owner, as what it does: a shutdown by force is a stop.
    const action = agentAction(info.described.action, info.params);
    const refused = lapsed(c, p, c.var.host.id, action) ?? consumeOrRefuse(c, p, request);
    if (refused) return refused;
    if (p.approvalId || !needsApproval(p.token.approval, action, info.params)) return null;
    const described = await named(c.var.host, { ...info.described, action });
    // Asked once more: a token revoked while the name was looked up must not leave a request waiting.
    return lapsed(c, p, c.var.host.id, action) ?? hold(c, p, { action: described.action, host: c.var.host, request, described, params: info.params });
  }

  /** A GET answer for a token with a guest limit: guests outside it are left out of listings. */
  async function filterPve(c: Ctx, p: AgentPrincipal, segments: string[], data: unknown): Promise<unknown> {
    if (!p.token.guests) return data;
    return filterListing(segments, data, await guestCheck(p.token, c.var.host));
  }

  /** The owner's approve: claims it (synchronously), runs it, answers what happened. */
  async function approve(id: string): Promise<Approval | { error: string; status: 404 | 409 }> {
    const existing = approvals.get(id);
    if (!existing) return { error: "No such approval", status: 404 };
    const a = approvals.claim(id);
    if (!a) return { error: `This request is ${existing.status}`, status: 409 };
    await run(a);
    return a;
  }

  function deny(id: string): Approval | { error: string; status: 404 | 409 } {
    const existing = approvals.get(id);
    if (!existing) return { error: "No such approval", status: 404 };
    return approvals.deny(id) ?? { error: `This request is ${existing.status}`, status: 409 };
  }

  return {
    store,
    approvals,
    authenticate,
    hostGate,
    checkPve,
    holdPve,
    filterPve,
    approve,
    deny,
    publicApproval,
    agentOf,
    record,
    /** A push and every notification channel, to the owner (token made, scope raised, revoked). */
    notifyOwner(note: PushNote) {
      try {
        deps.notify?.(note);
      } catch (e) {
        console.warn(`agents: notify failed: ${(e as Error).message}`);
      }
    },
    /** Sends an internal request as a token (MCP tools); the app sets this once it exists. */
    setDispatch(fn: Dispatch) {
      dispatch = fn;
    },
    dispatch(req: Request, call: AgentCall): Promise<Response> {
      if (!dispatch) return Promise.reject(new Error("agents: dispatch is not set"));
      return Promise.resolve(dispatch(req, { agentCall: call }));
    },
    start() {
      if (sweeper) return;
      sweeper = setInterval(() => approvals.sweep(), SWEEP_MS);
      sweeper.unref();
    },
    /** Stops the sweeper and wakes every long poll (`?wait=`), so a shutdown is not held up by them. */
    stop() {
      if (sweeper) clearInterval(sweeper);
      sweeper = null;
      approvals.stop();
    },
  };
}

export type Agents = ReturnType<typeof createAgents>;
