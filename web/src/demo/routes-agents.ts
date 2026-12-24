/** Agent tokens and approvals in the demo (docs/agents.md): two invented tokens and one
 *  pending approval. Tokens can be made, edited, revoked and deleted; approving the sample
 *  starts its action for real in the simulation. The "secret" is a made-up string. */
import type { AgentToken, AgentsState, Approval, ApprovalKey, TokenSettings } from "../lib/agents.ts";
import { record } from "./activity.ts";
import type { DemoState } from "./model.ts";
import { HttpError } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

export interface DemoAgents {
  tokens: AgentToken[];
  approvals: Approval[];
  next: number;
}

const APPROVAL_KEYS: ApprovalKey[] = ["start", "stop", "shutdown", "reboot", "snapshot", "backup", "rollback", "delete", "restore", "network", "firewall", "nodePower", "alerts", "config"];
const DEFAULT_APPROVAL: Record<ApprovalKey, boolean> = {
  start: false,
  stop: true,
  shutdown: true,
  reboot: true,
  snapshot: false,
  backup: false,
  rollback: true,
  delete: true,
  restore: true,
  network: true,
  firewall: true,
  nodePower: true,
  alerts: false,
  config: true,
};
const DAY = 86_400_000;

export function seedAgents(now: number): DemoAgents {
  const token = (id: string, name: string, scope: AgentToken["scope"], o: Partial<AgentToken> = {}): AgentToken => ({
    id,
    name,
    prefix: `ppa_${id.slice(0, 6)}`,
    scope,
    hosts: null,
    guests: null,
    ratePerMin: 60,
    approval: { ...DEFAULT_APPROVAL },
    approvalTimeoutMin: 15,
    createdAt: now - 20 * DAY,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: now - 40 * 60_000,
    lastIp: "10.20.0.21",
    status: "active",
    ...o,
  });
  return {
    tokens: [
      token("a1b2c3d4e5", "home-assistant", "operate", { hosts: ["home"], guests: { vmids: [], tags: ["media", "home"] } }),
      token("f6e5d4c3b2", "claude-desktop", "read", { createdAt: now - 3 * DAY, lastUsedAt: now - 5 * 60_000 }),
    ],
    approvals: [
      {
        id: "apr-1",
        tokenId: "a1b2c3d4e5",
        tokenName: "home-assistant",
        hostId: "home",
        hostName: "home",
        action: "guest.start",
        summary: "Start CT 120 immich",
        guest: { type: "lxc", vmid: 120, name: "immich" },
        node: "proxmox",
        paramKeys: [],
        params: [],
        method: "POST",
        path: "/api2/json/nodes/proxmox/lxc/120/status/start",
        status: "pending",
        createdAt: now - 2 * 60_000,
        // Long enough for a visitor to find it (a real one waits approvalTimeoutMin).
        expiresAt: now + 12 * 3600_000,
        decidedAt: null,
        result: null,
      },
    ],
    next: 2,
  };
}

/** Older stored demo states have none: add them on first use. */
function agents(state: DemoState): DemoAgents {
  state.agents ??= seedAgents(state.createdAt);
  return state.agents;
}

function view(c: Ctx): AgentsState {
  const a = agents(c.state);
  expire(a, c.now);
  return {
    tokens: a.tokens,
    hosts: c.state.hosts.map((h) => ({ id: h.id, name: h.name })),
    scopes: ["read", "operate", "admin"],
    approvalKeys: APPROVAL_KEYS,
    defaults: { approval: { ...DEFAULT_APPROVAL }, ratePerMin: 60, approvalTimeoutMin: 15 },
    pending: a.approvals.filter((x) => x.status === "pending").length,
  };
}

function expire(a: DemoAgents, now: number): void {
  for (const x of a.approvals) if (x.status === "pending" && x.expiresAt <= now) x.status = "expired";
  for (const t of a.tokens) if (t.status === "active" && t.expiresAt !== null && t.expiresAt <= now) t.status = "expired";
}

function settings(body: Record<string, unknown>, base?: AgentToken): TokenSettings {
  const name = String(body.name ?? base?.name ?? "").trim();
  if (!/^[\w .-]{1,64}$/.test(name)) throw new HttpError(400, "Invalid token settings", { name: "1 to 64 letters, digits, spaces, dots, dashes" });
  const scope = (body.scope ?? base?.scope ?? "read") as TokenSettings["scope"];
  if (!["read", "operate", "admin"].includes(scope)) throw new HttpError(400, "Invalid token settings", { scope: "read, operate or admin" });
  return {
    name,
    scope,
    hosts: (body.hosts as string[] | null | undefined) ?? base?.hosts ?? null,
    guests: (body.guests as TokenSettings["guests"] | undefined) ?? base?.guests ?? null,
    ratePerMin: Number(body.ratePerMin ?? base?.ratePerMin ?? 60),
    approval: { ...DEFAULT_APPROVAL, ...(base?.approval ?? {}), ...((body.approval as object | undefined) ?? {}) },
    approvalTimeoutMin: Number(body.approvalTimeoutMin ?? base?.approvalTimeoutMin ?? 15),
    expiresAt: body.expiresAt === undefined ? (base?.expiresAt ?? null) : (body.expiresAt as number | null),
  };
}

function findToken(c: Ctx): AgentToken {
  const t = agents(c.state).tokens.find((x) => x.id === c.p.id);
  if (!t) throw new HttpError(404, "No such token");
  return t;
}

function decide(c: Ctx, decision: "approve" | "deny"): Approval {
  const a = agents(c.state);
  expire(a, c.now);
  const x = a.approvals.find((y) => y.id === c.p.id);
  if (!x) throw new HttpError(404, "No such approval");
  if (x.status !== "pending") throw new HttpError(409, `This request is already ${x.status}`);
  x.decidedAt = c.now;
  if (decision === "deny") x.status = "denied";
  else {
    const host = c.state.hosts.find((h) => h.id === x.hostId);
    const g = host?.guests.find((y) => y.type === x.guest?.type && y.vmid === x.guest?.vmid);
    if (!host || !g || g.status === "running") {
      x.status = "failed";
      x.result = { status: 500, message: g?.status === "running" ? `CT ${g.vmid} already running` : "guest not found" };
    } else {
      const upid = c.server.startTask(host, { node: g.node, type: "vzstart", id: g.vmid, user: `root@pam!agent-${x.tokenName}`, effect: { k: "power", type: g.type, vmid: g.vmid, to: "running" } });
      x.status = "executed";
      x.result = { status: 200, upid };
    }
  }
  record(c.server, { kind: "settings", action: `approval.${decision}`, ok: true, host: x.hostId, hostName: x.hostName, summary: `${decision === "approve" ? "Approved" : "Denied"} “${x.summary}” for agent ${x.tokenName}` });
  return x;
}

export function registerAgents(r: Router): void {
  r.get("agents", view);
  r.post("agents", (c) => {
    const a = agents(c.state);
    const s = settings(c.body);
    const id = `d${(a.next++).toString(16).padStart(4, "0")}${Math.floor(c.server.random() * 0xfffff).toString(16)}`;
    const token: AgentToken = { id, prefix: `ppa_${id.slice(0, 6)}`, createdAt: c.now, revokedAt: null, lastUsedAt: null, lastIp: null, status: "active", ...s };
    a.tokens.push(token);
    record(c.server, { kind: "settings", action: "agent.create", ok: true, summary: `Made agent token ${token.name} (${token.scope})` });
    return { token, secret: `${token.prefix}_demo_not_a_real_secret_${id}` };
  });
  r.put("agents/:id", (c) => {
    const t = findToken(c);
    Object.assign(t, settings(c.body, t));
    return t;
  });
  r.post("agents/:id/revoke", (c) => {
    const t = findToken(c);
    t.revokedAt = c.now;
    t.status = "revoked";
    record(c.server, { kind: "settings", action: "agent.revoke", ok: true, summary: `Revoked agent token ${t.name}` });
    return t;
  });
  r.del("agents/:id", (c) => {
    const a = agents(c.state);
    const before = a.tokens.length;
    a.tokens = a.tokens.filter((x) => x.id !== c.p.id);
    return { removed: a.tokens.length < before };
  });
  r.get("approvals", (c) => {
    const a = agents(c.state);
    expire(a, c.now);
    return { approvals: [...a.approvals].sort((x, y) => y.createdAt - x.createdAt), pending: a.approvals.filter((x) => x.status === "pending").length };
  });
  r.post("approvals/:id/approve", (c) => decide(c, "approve"));
  r.post("approvals/:id/deny", (c) => decide(c, "deny"));
  r.post("mcp", () => {
    throw new HttpError(501, "The MCP endpoint is for agents on a real server: not available in the demo.");
  });
}
