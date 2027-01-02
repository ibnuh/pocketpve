import { inspect } from "node:util";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compressAnswers } from "./answer.ts";
import { createReceived } from "./received.ts";
import { CSRF_HEADER, CSRF_VALUE, fail, forwardedHost, hostAllowed, isHttps, requestHost, type AppEnv, type Deps } from "./http.ts";
import { HOST_HEADER } from "./hosts.ts";
import { activityMiddleware } from "./activity/middleware.ts";
import { logSafe } from "./activity/redact.ts";
import { RefusalBudget } from "./activity/refusals.ts";
import { activityRoutes } from "./routes/activity.ts";
import { alertRoutes } from "./routes/alerts.ts";
import { authRoutes, currentSession } from "./routes/auth.ts";
import { createAuthKit } from "./auth/kit.ts";
import { AuthStore } from "./auth/store.ts";
import { securityRoutes } from "./routes/security.ts";
import { lockRoutes } from "./routes/lock.ts";
import { oidcRoutes } from "./routes/oidc.ts";
import { sameOrigin } from "./console.ts";
import { consoleRoutes } from "./routes/console.ts";
import { ctUpdateRoutes } from "./routes/ct-updates.ts";
import { overviewRoutes } from "./routes/overview.ts";
import { guestRoutes } from "./routes/guest-find.ts";
import { forecastRoutes } from "./routes/forecast.ts";
import { backupRoutes } from "./routes/backups.ts";
import { restoreTestRoutes } from "./routes/restore-tests.ts";
import { logRoutes } from "./routes/log.ts";
import { pveRoutes } from "./routes/pve.ts";
import { sensorRoutes } from "./routes/sensors.ts";
import { wolRoutes } from "./routes/wol.ts";
import { serveSpa } from "./static.ts";
import { createAgents, hostRefusal, type AgentPrincipal, type Agents } from "./agents/service.ts";
import { AgentStore } from "./agents/tokens.ts";
import { agentRoutes, ownerAgentRoutes } from "./routes/agents.ts";
import { mcpRoutes } from "./routes/mcp.ts";

/** Request bodies: PVE parameters are small; the login body is a password. */
export const MAX_BODY = 256 * 1024;
export const MAX_LOGIN_BODY = 4 * 1024;
/** A passkey assertion: a signature, authenticator data and client data, all small. */
export const MAX_PASSKEY_BODY = 16 * 1024;

/**
 * `bodyLimit`, except for reads: they have no body, and looking for one makes the Node server
 * build a whole `Request` (with its abort signal) for every one of them.
 */
const limitBody = (maxSize: number): MiddlewareHandler => {
  const limit = bodyLimit({ maxSize, onError: (c) => c.json({ message: "Request body too large" }, 413) });
  return (c, next) => (c.req.method === "GET" || c.req.method === "HEAD" ? next() : limit(c, next));
};
const tooLarge = limitBody(MAX_BODY);
const loginTooLarge = limitBody(MAX_LOGIN_BODY);
const passkeyTooLarge = limitBody(MAX_PASSKEY_BODY);

/**
 * `'self'` in connect-src covers same-origin websockets in current browsers, but older
 * iOS Safari wants the ws(s) origin spelled out, so it is added when the Host is plain.
 */
function csp(host: string | undefined): string {
  const ws = host && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host) ? ` ws://${host} wss://${host}` : "";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // xterm.js and uPlot set inline styles
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${ws}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Browser features the app never uses. Passkeys, the clipboard (consoles) and fullscreen stay allowed. */
export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), midi=(), display-capture=()";

/** `warm` asks the hosts for what the first screen needs, ahead of anyone asking. It waits for none. */
export function createApp(deps: Deps): Hono<AppEnv> & { agents: Agents; warm: () => void } {
  const { config } = deps;
  const app = new Hono<AppEnv>();
  const auth = createAuthKit(config, deps.auth ?? AuthStore.memory(), deps.lock, deps.sessions);
  const agents = createAgents({
    store: deps.agentStore ?? AgentStore.memory(),
    hosts: deps.hosts,
    config,
    activity: deps.activity,
    notify: deps.alerts && !("unavailable" in deps.alerts) ? deps.alerts.notify : undefined,
    temporary: deps.restoreTests?.temporary,
  });

  app.use(async (c, next) => {
    const started = Date.now();
    await next();
    // Set on the answer's own headers: `c.header` copies a finished response each time.
    const headers = c.res.headers;
    const api = c.req.path.startsWith("/api/");
    // "Nothing changed" to a poll: there is no content for the rest to protect.
    if (api && c.res.status === 304) {
      headers.set("Cache-Control", "no-store");
      return;
    }
    headers.set("Content-Security-Policy", csp(requestHost({ host: c.req.header("host"), "x-forwarded-host": c.req.header("x-forwarded-host") }, c.env?.incoming, config.trustedProxies)));
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Permissions-Policy", PERMISSIONS_POLICY);
    // Only on a response that came over HTTPS (directly or through the proxy): browsers ignore it on http.
    if (isHttps(c.env?.incoming, config.trustedProxies)) headers.set("Strict-Transport-Security", "max-age=31536000");
    if (api) headers.set("Cache-Control", "no-store");
    // Path only: query strings and bodies never reach the log. It arrives percent-decoded.
    if (c.res.status >= 400) console.warn(`${c.req.method} ${logSafe(c.req.path)} ${c.res.status} ${Date.now() - started}ms`);
  });
  app.use(compressAnswers());

  // Before everything else, the SPA included: a page reached through a rebound DNS name gets nothing.
  app.use(async (c, next) => {
    // The health probe is exempt so container and systemd checks can use any local address.
    // An internal request (an MCP tool, an approved request) never crossed the network.
    if (c.req.path !== "/api/health" && !c.env?.agentCall && !hostAllowed(config.allowedHosts, c.req.header("host"), c.req.header("x-forwarded-host")))
      return fail(c, 421, "This host name is not served here (APP_ALLOWED_HOSTS)");
    await next();
  });

  app.onError((err, c) => {
    // Line by line: a stack trace stays readable, and text from outside cannot start a line.
    const trace = inspect(err).slice(0, 4000).split("\n").map((line) => logSafe(line));
    console.error(`${c.req.method} ${logSafe(c.req.path)} failed: ${trace.join("\n    ")}`);
    return fail(c, 500, "Internal server error");
  });

  const received = createReceived();
  app.get("/api/health", (c) => {
    const asked = c.req.query("requests");
    if (asked === undefined) return c.json({ ok: true });
    // Asked because connections went dead: the next question must not reuse this one.
    return c.json({ ok: true, received: received.among(asked) }, 200, { Connection: "close" });
  });
  app.use("/api/*", received.middleware);

  // Agent tokens (Authorization: Bearer ppa_…): authenticated before the CSRF check, which
  // they skip (a browser cannot attach the header cross-site), and kept to their allowlist.
  app.use("/api/*", agents.authenticate);
  app.use("/api/*", async (c, next) => {
    if (c.get("agent")) return next();
    const safe = c.req.method === "GET" || c.req.method === "HEAD";
    if (!safe && c.req.header(CSRF_HEADER) !== CSRF_VALUE) return fail(c, 403, "Missing X-Requested-With header");
    // Defence in depth next to the header: a browser that names a foreign Origin is refused.
    // X-Forwarded-Host counts only from a trusted proxy. The scheme is not compared here: the
    // CSRF header already forces a preflight that a page on another scheme cannot pass.
    const fwd = forwardedHost({ "x-forwarded-host": c.req.header("x-forwarded-host") }, c.env?.incoming, config.trustedProxies);
    if (!safe && c.req.header("origin") !== undefined && !sameOrigin({ origin: c.req.header("origin"), host: c.req.header("host"), ...(fwd ? { "x-forwarded-host": fwd } : {}) }))
      return fail(c, 403, "Cross-origin request refused");
    await next();
  });
  app.use("/api/auth/login", loginTooLarge);
  app.use("/api/auth/passkey/*", passkeyTooLarge);
  app.use("/api/lock/*", passkeyTooLarge);
  app.use("/api/*", tooLarge);
  // One budget for every refusal that needs no sign-in, however it came in.
  const refusals = deps.activity ? new RefusalBudget(deps.activity) : null;
  if (deps.activity) app.use("/api/*", activityMiddleware(deps.activity, { ...deps, lock: auth.lock, sessions: auth.sessions, refusals: refusals! }));

  app.route("/api/auth/oidc", oidcRoutes(deps, auth, refusals));
  const signIn = authRoutes(deps, auth);
  app.route("/api/auth", signIn);
  // Answers a locked session too: it is how one unlocks.
  app.route("/api/lock", lockRoutes(auth));

  app.use("/api/*", async (c, next) => {
    if (c.get("agent")) return next();
    // The body first (the routes get this same copy): a request that holds it back is judged by
    // the session as it is once the change can be made, not as it was before a sign-out or a lock.
    const safe = c.req.method === "GET" || c.req.method === "HEAD";
    if (!safe && auth.sessions.fromCookies(c.req.header("cookie"))) await c.req.text().catch(() => {});
    const session = currentSession(c, auth);
    if (!session) return fail(c, 401, "unauthenticated");
    // The app lock: a locked session gets nothing until it unlocks. A refused request is
    // not activity; an accepted one moves the lock timer on, when it comes from the app itself:
    // a page elsewhere on the same site can send plain reads, but not this header.
    if (auth.lock.state(session).locked) return fail(c, 423, "This device is locked");
    // The old cookie after "Sign out other devices" passes for reads already on their way. A copy
    // of it in other hands must not use those seconds to change anything.
    if (session.ending && !safe) return fail(c, 409, "Other devices were just signed out: try again");
    if (c.req.header(CSRF_HEADER) === CSRF_VALUE) auth.lock.touch(session);
    c.set("session", session);
    await next();
  });
  app.route("/api/security", securityRoutes(auth, deps.alerts));
  // Token management and approvals: the owner's session only. What agents call themselves.
  app.route("/api", ownerAgentRoutes(deps, agents, auth.lock));
  app.route("/api/agent", agentRoutes(deps, agents));
  app.route("/api/mcp", mcpRoutes(agents));
  // Not tied to one host: a stale X-PocketPVE-Host must not hide the log.
  app.route("/api/activity", activityRoutes(deps.activity));
  // Every host at once, like the overview, which says which ones are down.
  const overview = overviewRoutes(deps);
  app.route("/api/overview", overview);
  app.route("/api/guests", guestRoutes(deps, overview.downSince));
  // Every route below works on one Proxmox host: the one the request names, or the first.
  app.use("/api/*", async (c, next) => {
    const named = c.req.header(HOST_HEADER);
    // One answer for every host outside a token's limit, whether it exists or not, over MCP too.
    // (An approved request carries the host it was made with.)
    const agent = c.get("agent") as AgentPrincipal | undefined;
    if (named && agent?.token.hosts && !agent.approvalId && !agent.token.hosts.includes(named))
      return fail(c, 403, `${hostRefusal(named)}; name an allowed one in X-PocketPVE-Host`);
    const host = deps.hosts.pick(named);
    if (!host) return fail(c, 400, "Unknown Proxmox host (X-PocketPVE-Host)");
    c.set("host", host);
    await next();
  });
  app.use("/api/*", agents.hostGate);

  app.route("/api/pve", pveRoutes(deps, agents, overview.configWritten));
  app.route("/api/console", consoleRoutes(deps));
  // Not on the agent allowlist (agents/service.ts): agents read logs through /api/pve.
  app.route("/api/host/log", logRoutes());
  app.route("/api/host", sensorRoutes(deps));
  app.route("/api/host/updates", ctUpdateRoutes(deps));
  app.route("/api/hosts", wolRoutes(deps));
  if (deps.alerts) app.route("/api/alerts", alertRoutes(deps.alerts));
  if (deps.forecasts) app.route("/api/forecast", forecastRoutes(deps.forecasts));
  if (deps.backups) app.route("/api/backups", backupRoutes(deps.backups, deps.alerts, deps.restoreTests?.copies));
  // Not on the agent allowlist (agents/service.ts), so no token reaches it.
  if (deps.restoreTests) app.route("/api/backup-tests", restoreTestRoutes(deps.restoreTests));
  app.all("/api/*", (c) => fail(c, 404, "Not found"));

  app.all("*", serveSpa(deps.distDir));
  agents.setDispatch((req, env) => app.fetch(req, env));
  const warm = () => {
    signIn.warm();
    overview.warm();
  };
  return Object.assign(app, { agents, warm });
}
