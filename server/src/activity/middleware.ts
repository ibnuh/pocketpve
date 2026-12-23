/**
 * Records what was done through the API. One middleware on `/api/*`: after the route has
 * answered it looks at the method, path and status (and, for a few routes, a handful of
 * allow-listed body keys) and records an event. The Proxmox passthrough describes its own
 * request in `c.var.audit`, since it has already parsed the path and parameters.
 *
 * Nothing here can fail or slow a request: the event is built after the answer is ready,
 * in the background, and every error is swallowed.
 */
import type { MiddlewareHandler } from "hono";
import type { Config } from "../config.ts";
import type { Hosts } from "../hosts.ts";
import type { AppEnv, Ctx } from "../http.ts";
import { clientIp } from "../http.ts";
import { COOKIE_NAME, readCookie, verifySession } from "../session.ts";
import { whoFromHeaders, whoFromSetCookie } from "./device.ts";
import type { Activity } from "./log.ts";
import { capError, capValue, changedKeys, pickFields } from "./redact.ts";
import type { ActivityInput, FieldValue } from "./types.ts";
import type { AgentPrincipal } from "../agents/service.ts";

/** What a route adds to its own event (`c.set("audit", …)`). */
export type AuditNote = Partial<ActivityInput>;

export function addAudit(c: Ctx, note: AuditNote): void {
  const current = c.get("audit") as AuditNote | undefined;
  c.set("audit", { ...current, ...note, ...(current?.fields || note.fields ? { fields: { ...current?.fields, ...note.fields } } : {}) });
}

const ALERT_ACTIONS = new Set(["ack", "unack", "snooze", "unsnooze", "dismiss", "mute"]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function jsonBody(c: Ctx): Promise<Record<string, unknown> | null> {
  try {
    const body = (await c.req.json()) as unknown;
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

export interface ActivityDeps {
  config: Config;
  hosts: Hosts;
}

export function activityMiddleware(activity: Activity, { config, hosts }: ActivityDeps): MiddlewareHandler<AppEnv> {
  const ipOf = (c: Ctx) => clientIp(c.env?.incoming?.socket.remoteAddress, c.env?.incoming?.headers["x-forwarded-for"], config.trustedProxies);

  /** The event for a finished request, or null when it is not one we keep. */
  async function build(c: Ctx, res: Response, copy: Response | null): Promise<ActivityInput | null> {
    const path = c.req.path;
    const status = res.status;
    const ua = c.req.header("user-agent");
    const failed = status >= 400;
    const answer = copy ? ((await copy.json().catch(() => null)) as Record<string, unknown> | null) : null;
    // Our own `{ message }`; never any other part of a response body.
    const error = failed ? capError(answer?.message) : undefined;
    const base = { ok: !failed, status, ...(error ? { error } : {}) };

    // Sign-in: success is a new session cookie; failures are the refusals (not 429, which
    // would let anyone fill the log, and not "a code is needed").
    if (path === "/api/auth/login" || path === "/api/auth/passkey/login") {
      const passkey = path.endsWith("/passkey/login");
      const setCookie = res.headers.get("set-cookie");
      const token = setCookie ? readCookie(setCookie.split(";")[0], COOKIE_NAME) : undefined;
      const session = verifySession(config.sessionKey, token);
      if (session) {
        return { kind: "auth", action: "signin", ...base, ip: ipOf(c), ...whoFromSetCookie(config.sessionKey, setCookie, ua), fields: { method: session.method } };
      }
      if (status !== 400 && status !== 401 && status !== 403) return null;
      const body = passkey ? null : await jsonBody(c);
      const method = passkey ? "passkey" : body?.code !== undefined && body.code !== "" ? "password+2fa" : "password";
      return { kind: "auth", action: "signin", ...base, ok: false, ip: ipOf(c), device: whoFromHeaders(config.sessionKey, undefined, ua).device, fields: { method } };
    }

    // Everything else only for a signed-in session or an agent token. A request an agent's
    // token was refused before it was known (401) is not kept; one held for approval (202)
    // is recorded by the approvals as `approval.request`.
    const agent = c.get("agent") as AgentPrincipal | undefined;
    const cookie = c.req.header("cookie");
    if (agent && status === 202) return null;
    if (!agent && !verifySession(config.sessionKey, readCookie(cookie, COOKIE_NAME))) return null;
    const who = agent
      ? { device: "Agent", session: agent.token.id.slice(0, 6), agent: agent.token.name, ...(agent.approvalId ? {} : { ip: agent.ip }) }
      : whoFromHeaders(config.sessionKey, cookie, ua);
    const note = c.get("audit") as AuditNote | undefined;
    const host = c.get("host") as AppEnv["Variables"]["host"] | undefined;
    const at = host ? { host: host.id, hostName: host.name } : {};

    if (path === "/api/auth/logout") return { kind: "auth", action: "signout", ...base, ...who };

    if (path.startsWith("/api/pve/")) {
      if (!note?.action || !note.kind) return null;
      return { ...note, kind: note.kind, action: note.action, ...base, ...at, ...who };
    }

    const lockPath = /^\/api\/lock\/(lock|unlock|settings)$/.exec(path);
    if (lockPath) {
      // 429 would let anyone fill the log; "a code is needed" is not an answer yet.
      if (status === 429 || answer?.need) return null;
      const action = lockPath[1] === "settings" ? "lock.settings" : lockPath[1]!;
      return { kind: "auth", action, ...base, ...who, ...(note?.fields ? { fields: note.fields } : {}) };
    }

    const security = /^\/api\/security\/(passkeys(?:\/[^/]+\/(rename|delete))?|totp\/(enable|disable|recovery-codes))$/.exec(path);
    if (security) {
      const action = security[3]
        ? security[3] === "recovery-codes"
          ? "totp.recovery"
          : `totp.${security[3]}`
        : security[2]
          ? `passkey.${security[2]}`
          : "passkey.add";
      const fields = action === "passkey.add" || action === "passkey.rename" ? pickFields(await jsonBody(c), ["name"]) : note?.fields;
      return { kind: "auth", action, ...base, ...who, ...(fields ? { fields } : {}) };
    }

    // Notification channels: the channel and the names of the fields that changed (set by the
    // route), never a value; secrets are only ever named ("token").
    const channel = /^\/api\/alerts\/channels(?:\/([a-z]+)(\/test)?)?$/.exec(path);
    if (channel) {
      const f = note?.fields ?? {};
      const fields: Record<string, FieldValue> = {};
      const name = capValue(f.channel, 20);
      const changed = capValue(f.changed, 200);
      if (name !== undefined) fields.channel = name;
      if (changed !== undefined) fields.changed = changed;
      const action = !channel[1] ? "settings.notify" : channel[2] ? "channel.test" : c.req.method === "DELETE" ? "channel.remove" : "channel.update";
      return { kind: "settings", action, ...base, ...who, ...(Object.keys(fields).length ? { fields } : {}) };
    }
    // Names of the changed fields only: the ping URL is a secret.
    if (path === "/api/alerts/ping") {
      const changed = capValue(note?.fields?.changed, 100);
      return { kind: "settings", action: "settings.ping", ...base, ...who, ...(changed !== undefined ? { fields: { changed } } : {}) };
    }
    if (path === "/api/alerts/ping/test") return { kind: "settings", action: "ping.test", ...base, ...who };
    if (path === "/api/alerts/summary/test") return { kind: "settings", action: "summary.test", ...base, ...who };

    const alert = /^\/api\/alerts\/([a-z]+)$/.exec(path);
    if (alert && ALERT_ACTIONS.has(alert[1]!)) {
      const body = await jsonBody(c);
      const id = typeof body?.id === "string" ? body.id : "";
      const owner = hosts.list.find((h) => id.startsWith(`${h.id}/`));
      const fields: Record<string, FieldValue> = {};
      const alertId = capValue(id, 120);
      if (alertId !== undefined) fields.alertId = alertId;
      const duration = capValue(body?.duration);
      if (alert[1] === "snooze" && duration !== undefined) fields.duration = duration;
      if (!failed && alert[1] !== "mute") {
        const title = capValue(answer?.title, 120);
        if (title !== undefined) fields.alert = title;
      }
      return {
        kind: "alert",
        action: `alert.${alert[1]}`,
        ...base,
        ...who,
        ...(owner ? { host: owner.id, hostName: owner.name } : {}),
        fields,
      };
    }
    if (path === "/api/alerts/settings") {
      const keys = changedKeys(await jsonBody(c));
      return { kind: "settings", action: "settings.alerts", ...base, ...who, ...(keys ? { fields: { keys } } : {}) };
    }

    const wake = /^\/api\/hosts\/([^/]+)\/wake$/.exec(path);
    if (wake) {
      const target = hosts.list.find((h) => h.id === decodeURIComponent(wake[1]!));
      if (!target) return null;
      return { kind: "power", action: "wol.send", ...base, ...who, host: target.id, hostName: target.name };
    }
    const test = /^\/api\/backup-tests(?:\/[^/]+\/(cancel|retry|forget))?$/.exec(path);
    // A started test is recorded by the job itself (with its result and cleanup); only refusals here.
    if (test && (test[1] || failed))
      return { kind: "backup", action: `backup-test.${test[1] ?? "start"}`, ...base, ...who, ...at, ...(note?.fields ? { fields: note.fields } : {}) };
    if (path === "/api/host/sensors/install") return { kind: "config", action: "sensors.install", ...base, ...who, ...at };
    // The route's note wins: it knows the guest's name, and whether apt itself failed.
    if (/^\/api\/host\/updates\/\d+\/check$/.test(path)) return { kind: "config", action: "guest.apt-update", ...base, ...at, ...who, ...note };
    return null;
  }

  return async (c, next) => {
    await next();
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
    try {
      const res = c.res;
      // Cloned now, before the body is streamed out. Only errors (for `message`), alert
      // actions (for the alert's title) and unlocks (for "a code is needed") are looked at.
      const copy = res.status >= 400 || c.req.path.startsWith("/api/alerts/") || c.req.path === "/api/lock/unlock" ? res.clone() : null;
      void build(c, res, copy)
        .then((input) => {
          // An approved request names its approval.
          const approval = (c.get("agent") as AgentPrincipal | undefined)?.approvalId;
          if (input && approval) input.fields = { ...input.fields, approval };
          if (input) activity.record(input);
        })
        .catch((e: unknown) => console.warn(`activity: cannot describe ${method} ${c.req.path}: ${(e as Error).message}`));
    } catch {
      /* never let the log break an answer */
    }
  };
}
