/**
 * Agent tokens and approvals.
 *
 * - The owner's routes (`/api/agents`, `/api/approvals`) answer a signed-in, unlocked session
 *   only; an agent token never reaches them (they are not on its allowlist, and are refused
 *   here again).
 * - The agent's own routes (`/api/agent/me`, `/api/agent/approvals[/:id]`) answer a token only.
 */
import { Hono } from "hono";
import type { Agents } from "../agents/service.ts";
import { publicApproval } from "../agents/approvals.ts";
import { DEFAULT_APPROVAL, APPROVAL_KEYS, SCOPES } from "../agents/policy.ts";
import { DEFAULT_APPROVAL_TIMEOUT_MIN, DEFAULT_RATE_PER_MIN, parseSettings, type TokenSettings } from "../agents/tokens.ts";
import { whoFromHeaders } from "../activity/device.ts";
import type { AppEnv, Ctx, Deps } from "../http.ts";
import { clientIp, fail } from "../http.ts";
import type { AppLock } from "../auth/applock.ts";
import { widens } from "../agents/tokens.ts";

async function body(c: Ctx): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

const settingsOf = (t: TokenSettings): TokenSettings => ({
  name: t.name,
  scope: t.scope,
  hosts: t.hosts,
  guests: t.guests,
  ratePerMin: t.ratePerMin,
  approval: t.approval,
  approvalTimeoutMin: t.approvalTimeoutMin,
  expiresAt: t.expiresAt,
});

/** The answer when a change needs the owner verified again (the same as the app lock's). */
export const VERIFY_FIRST = "Verify it is you first";

/**
 * A token is a lasting credential: making one, or giving one more, needs a factor (passkey or
 * password, via `POST /api/lock/unlock` or a sign-in) verified in the last 5 minutes, so a
 * stolen unlocked session cannot mint one quietly. Revoking, deleting and narrowing do not.
 */
export function ownerAgentRoutes({ config, hosts }: Deps, agents: Agents, lock: AppLock) {
  const app = new Hono<AppEnv>();
  const { store, approvals } = agents;
  const hostIds = hosts.list.map((h) => h.id);
  /** The owner's device and address, for the activity log. */
  const who = (c: Ctx) => ({
    ...whoFromHeaders(config.sessionKey, c.req.header("cookie"), c.req.header("user-agent")),
    ip: clientIp(c.env?.incoming?.socket.remoteAddress, c.env?.incoming?.headers["x-forwarded-for"], config.trustedProxies),
  });

  // Belt and braces: the token allowlist already keeps agents out of here.
  app.use("/agents/*", async (c, next) => (c.get("agent") ? fail(c, 403, "Agent tokens cannot manage tokens") : next()));
  app.use("/agents", async (c, next) => (c.get("agent") ? fail(c, 403, "Agent tokens cannot manage tokens") : next()));
  app.use("/approvals/*", async (c, next) => (c.get("agent") ? fail(c, 403, "Agent tokens cannot decide approvals") : next()));
  app.use("/approvals", async (c, next) => (c.get("agent") ? fail(c, 403, "Agent tokens cannot decide approvals") : next()));

  const saveFailed = (c: Ctx, e: unknown) => {
    console.warn(`Cannot write agents.json: ${(e as Error).message}`);
    return fail(c, 500, "The server cannot save agent tokens: check that DATA_DIR is writable");
  };

  app.get("/agents", (c) =>
    c.json({
      tokens: store.list().map((t) => store.public(t)),
      hosts: hosts.list.map((h) => ({ id: h.id, name: h.name })),
      scopes: SCOPES,
      approvalKeys: APPROVAL_KEYS,
      defaults: { approval: DEFAULT_APPROVAL, ratePerMin: DEFAULT_RATE_PER_MIN, approvalTimeoutMin: DEFAULT_APPROVAL_TIMEOUT_MIN },
      pending: approvals.pendingCount(),
    }),
  );

  const fresh = (c: Ctx) => lock.recentlyVerified(c.get("session")?.sid);
  const verifyFirst = (c: Ctx, why: string[]) => c.json({ message: VERIFY_FIRST, need: "verify", widens: why }, 403);

  app.post("/agents", async (c) => {
    const parsed = parseSettings(await body(c), null, hostIds);
    if ("errors" in parsed) return fail(c, 400, "Invalid token settings", parsed.errors);
    if (!fresh(c)) return verifyFirst(c, ["new"]);
    let made;
    try {
      made = await store.create(parsed.settings, Date.now(), c.get("session")?.owner);
    } catch (e) {
      return saveFailed(c, e);
    }
    if ("error" in made) return fail(c, 409, made.error);
    agents.record({ kind: "agent", action: "agent.create", ok: true, ...who(c), fields: { name: made.token.name, scope: made.token.scope } });
    agents.notifyOwner({
      title: "Agent token created",
      body: `New agent token '${made.token.name}' (${made.token.scope}) created from ${who(c).device}`,
      url: "/settings#agents",
    });
    // The only time the secret leaves the server.
    return c.json({ token: store.public(made.token), secret: made.secret }, 201);
  });

  app.put("/agents/:id", async (c) => {
    // The body first: nothing may be awaited between reading the token and writing it, or a
    // body sent slowly would be judged against (and bring back) settings narrowed meanwhile.
    const input = await body(c);
    const t = store.get(c.req.param("id"));
    if (!t) return fail(c, 404, "No such token");
    const before = settingsOf(t);
    const parsed = parseSettings(input, before, hostIds);
    if ("errors" in parsed) return fail(c, 400, "Invalid token settings", parsed.errors);
    const wider = widens(before, parsed.settings);
    if (wider.length && !fresh(c)) return verifyFirst(c, wider);
    try {
      await store.update(t.id, parsed.settings);
    } catch (e) {
      return saveFailed(c, e);
    }
    agents.record({ kind: "agent", action: "agent.update", ok: true, ...who(c), fields: { name: t.name, scope: t.scope, ...(wider.length ? { widened: wider.join(",") } : {}) } });
    if (wider.includes("scope"))
      agents.notifyOwner({
        title: "Agent token scope raised",
        body: `Agent token '${t.name}' raised from ${before.scope} to ${t.scope} from ${who(c).device}`,
        url: "/settings#agents",
      });
    return c.json(store.public(t));
  });

  app.post("/agents/:id/revoke", async (c) => {
    const id = c.req.param("id");
    let t;
    try {
      t = await store.revoke(id);
    } catch (e) {
      return saveFailed(c, e);
    }
    if (!t) return fail(c, 404, "No such token");
    approvals.cancelToken(id);
    agents.record({ kind: "agent", action: "agent.revoke", ok: true, ...who(c), fields: { name: t.name } });
    agents.notifyOwner({ title: "Agent token revoked", body: `Agent token '${t.name}' (${t.scope}) revoked from ${who(c).device}`, url: "/settings#agents" });
    return c.json(store.public(t));
  });

  app.delete("/agents/:id", async (c) => {
    const id = c.req.param("id");
    const t = store.get(id);
    if (!t) return fail(c, 404, "No such token");
    try {
      await store.remove(id);
    } catch (e) {
      return saveFailed(c, e);
    }
    approvals.cancelToken(id);
    agents.record({ kind: "agent", action: "agent.delete", ok: true, ...who(c), fields: { name: t.name } });
    if (t.revokedAt === null)
      agents.notifyOwner({ title: "Agent token revoked", body: `Agent token '${t.name}' (${t.scope}) deleted from ${who(c).device}`, url: "/settings#agents" });
    return c.json({ removed: true });
  });

  app.get("/approvals", (c) => {
    const list = approvals.list();
    return c.json({ approvals: list.map(publicApproval), pending: list.filter((a) => a.status === "pending").length });
  });

  const decided = (c: Ctx, action: "approval.approve" | "approval.deny", a: ReturnType<typeof publicApproval>, ok: boolean) =>
    agents.record({
      kind: "agent",
      action,
      ok,
      ...who(c),
      host: a.hostId,
      hostName: a.hostName,
      ...(a.node ? { node: a.node } : {}),
      ...(a.guest ? { guest: a.guest } : {}),
      ...(a.result?.upid ? { upid: a.result.upid } : {}),
      fields: { approval: a.id, request: a.action, agent: a.tokenName },
    });

  app.post("/approvals/:id/approve", async (c) => {
    const result = await agents.approve(c.req.param("id"));
    if ("error" in result) return fail(c, result.status, result.error);
    const a = publicApproval(result);
    decided(c, "approval.approve", a, true);
    return c.json(a);
  });

  app.post("/approvals/:id/deny", (c) => {
    const result = agents.deny(c.req.param("id"));
    if ("error" in result) return fail(c, result.status, result.error);
    const a = publicApproval(result);
    decided(c, "approval.deny", a, true);
    return c.json(a);
  });

  return app;
}

/** Longest a poll may wait for a decision. */
export const MAX_WAIT_S = 60;

export function agentRoutes({ hosts }: Deps, agents: Agents) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => (c.get("agent") ? next() : fail(c, 403, "These routes are for agent tokens (Authorization: Bearer ppa_…)")));

  app.get("/me", (c) => {
    const t = c.get("agent")!.token;
    return c.json({
      id: t.id,
      name: t.name,
      scope: t.scope,
      hosts: hosts.list.filter((h) => t.hosts === null || t.hosts.includes(h.id)).map((h) => ({ id: h.id, name: h.name })),
      guests: t.guests,
      ratePerMin: t.ratePerMin,
      approval: t.approval,
      approvalTimeoutMin: t.approvalTimeoutMin,
      expiresAt: t.expiresAt,
    });
  });

  app.get("/approvals", (c) => {
    const t = c.get("agent")!.token;
    return c.json({ approvals: agents.approvals.list().filter((a) => a.tokenId === t.id).map(publicApproval) });
  });

  // `?wait=N` (seconds, at most 60): a long poll that answers as soon as the request is decided.
  app.get("/approvals/:id", async (c) => {
    const t = c.get("agent")!.token;
    const id = c.req.param("id");
    const mine = () => {
      const a = agents.approvals.get(id);
      return a && a.tokenId === t.id ? a : undefined;
    };
    let a = mine();
    if (!a) return fail(c, 404, "No such approval for this token");
    const wait = Math.min(MAX_WAIT_S, Math.max(0, Number.parseInt(c.req.query("wait") ?? "0", 10) || 0));
    const deadline = Date.now() + wait * 1000;
    while ((a.status === "pending" || a.status === "approved") && Date.now() < deadline) {
      const left = deadline - Date.now();
      const why = await agents.approvals.wait(id, Math.max(50, a.status === "pending" ? Math.min(left, a.expiresAt - Date.now() + 50) : left), c.req.raw.signal);
      a = mine();
      if (!a) return fail(c, 404, "No such approval for this token");
      // The server is shutting down, or the agent hung up: answer with what is known now.
      if (why === "stopped" || why === "aborted") break;
    }
    return c.json(publicApproval(a));
  });

  return app;
}
