import { Hono } from "hono";
import { SNOOZE_DURATIONS, type AlertAction, type SnoozeDuration } from "../alerts/engine.ts";
import { CHANNEL_KINDS, type ChannelKind } from "../alerts/channels/config.ts";
import type { Alerts } from "../alerts/service.ts";
import type { Mute } from "../alerts/types.ts";
import { addAudit } from "../activity/middleware.ts";
import { uaFamily } from "../activity/device.ts";
import { fail, jsonBody, type AppEnv, type Ctx } from "../http.ts";

/** What the routes get: the running service, or why alerts are off (unwritable DATA_DIR, damaged file). */
export type AlertsDep = Alerts | { unavailable: string };

const endpointOf = (b: unknown) =>
  typeof b === "object" && b !== null && typeof (b as { endpoint?: unknown }).endpoint === "string" ? (b as { endpoint: string }).endpoint : null;

const idOf = (b: unknown) =>
  typeof b === "object" && b !== null && typeof (b as { id?: unknown }).id === "string" && (b as { id: string }).id.length <= 2000 ? (b as { id: string }).id : null;

/**
 * A settings patch with `unmute: { host, rule, subject }` as the whole `muted` list without that
 * one entry, so that a client need not send back a list it may have read a while ago. Any other
 * body as it is; null when `unmute` is not of that shape.
 */
export function withoutMute(current: { muted: Mute[] }, body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("unmute" in body)) return body;
  const { unmute, ...rest } = body;
  const m = (typeof unmute === "object" && unmute !== null ? unmute : {}) as Partial<Mute>;
  if (typeof m.host !== "string" || typeof m.rule !== "string" || typeof m.subject !== "string") return null;
  return { ...rest, muted: current.muted.filter((x) => x.host !== m.host || x.rule !== m.rule || x.subject !== m.subject) };
}

/** `/api/alerts/*`; behind the session and CSRF guards like every other API route. */
export function alertRoutes(dep: AlertsDep) {
  const app = new Hono<AppEnv>();
  if ("unavailable" in dep) {
    app.all("*", (c) => fail(c, 503, dep.unavailable));
    return app;
  }
  const alerts = dep;

  app.get("/", (c) => c.json(alerts.list()));

  app.get("/settings", (c) => c.json(alerts.settings()));
  app.put("/settings", async (c) => {
    const body = await jsonBody(c);
    const patch = withoutMute(alerts.settings(), body);
    if (patch === null) return fail(c, 400, "Invalid settings", { unmute: "must be { host, rule, subject }" });
    // No await since the list was read, so a mute added meanwhile is not lost.
    const result = await alerts.updateSettings(patch);
    if ("errors" in result) return fail(c, 400, "Invalid settings", result.errors);
    return c.json(result.settings);
  });

  // The alert id goes in the body: it holds "/", ":" and sometimes a whole UPID.
  const action = (path: string, make: (b: Record<string, unknown>) => AlertAction | string) =>
    app.post(path, async (c) => {
      const b = await jsonBody(c);
      const id = idOf(b);
      if (!id) return fail(c, 400, "Body must be { id }");
      const a = make(b as Record<string, unknown>);
      if (typeof a === "string") return fail(c, 400, a);
      const result = await alerts.act(id, a);
      if ("error" in result) return fail(c, result.status, result.error);
      return c.json(result.alert);
    });
  action("/ack", () => ({ type: "ack" }));
  action("/unack", () => ({ type: "unack" }));
  action("/snooze", (b) =>
    typeof b.duration === "string" && Object.hasOwn(SNOOZE_DURATIONS, b.duration)
      ? { type: "snooze", duration: b.duration as SnoozeDuration }
      : `duration must be one of ${Object.keys(SNOOZE_DURATIONS).join(", ")}`,
  );
  action("/unsnooze", () => ({ type: "unsnooze" }));
  action("/dismiss", () => ({ type: "dismiss" }));
  app.post("/mute", async (c) => {
    const id = idOf(await jsonBody(c));
    if (!id) return fail(c, 400, "Body must be { id }");
    const result = await alerts.mute(id);
    if ("error" in result) return fail(c, result.status, result.error);
    return c.json(result);
  });

  app.get("/push/key", (c) => c.json({ publicKey: alerts.publicKey() }));
  app.post("/push/subscription", async (c) => {
    const result = await alerts.subscribe(await jsonBody(c), c.req.header("user-agent"));
    if ("error" in result) return fail(c, 400, result.error);
    addAudit(c, { action: "push.subscribe", fields: { pushDevice: uaFamily(c.req.header("user-agent")) } });
    return c.json({ ok: true });
  });
  app.delete("/push/subscription", async (c) => {
    const endpoint = endpointOf(await jsonBody(c));
    if (!endpoint) return fail(c, 400, "Body must be { endpoint }");
    const device = alerts.deviceList(endpoint).find((d) => d.current)?.device;
    const removed = await alerts.unsubscribe(endpoint);
    if (removed) addAudit(c, { action: "push.remove", ...(device ? { fields: { pushDevice: device } } : {}) });
    return c.json({ removed });
  });
  // POST, not GET: the endpoint is a capability and does not belong in a URL or a log line.
  app.post("/push/status", async (c) => {
    const endpoint = endpointOf(await jsonBody(c));
    return c.json({ subscribed: endpoint ? alerts.isSubscribed(endpoint) : false, devices: alerts.devices(), list: alerts.deviceList(endpoint ?? undefined) });
  });
  // By id, so the owner can end a device they do not have at hand.
  app.delete("/push/devices/:id", async (c) => {
    const id = c.req.param("id");
    const device = alerts.deviceList().find((d) => d.id === id)?.device;
    if (!(await alerts.removeDevice(id))) return fail(c, 404, "No such device");
    addAudit(c, { action: "push.remove", ...(device ? { fields: { pushDevice: device } } : {}) });
    return c.json({ ok: true });
  });
  app.delete("/push/devices", async (c) => {
    const removed = await alerts.removeAllDevices();
    if (removed) addAudit(c, { action: "push.remove-all", fields: { count: removed } });
    return c.json({ removed });
  });

  // Notification channels (ntfy, Telegram, Gotify, email, webhook). Every answer goes through
  // `publicChannels`: secrets are reported as set or not, never sent.
  const channels = alerts.channels;
  if (channels) {
    const kindOf = (c: Ctx): ChannelKind | null => {
      const k = c.req.param("kind");
      return CHANNEL_KINDS.includes(k as ChannelKind) ? (k as ChannelKind) : null;
    };
    const damaged = () => !channels.writable;
    const DAMAGED = "channels.json in DATA_DIR cannot be read; fix it or move it away (see the server log)";

    app.get("/channels", (c) => c.json(channels.view()));
    app.put("/channels", async (c) => {
      if (damaged()) return fail(c, 503, DAMAGED);
      const result = await channels.updateGlobal(await jsonBody(c));
      if ("errors" in result) return fail(c, 400, "Invalid settings", result.errors);
      if (result.changed.length) addAudit(c, { fields: { changed: result.changed.join(", ") } });
      return c.json(result.view);
    });
    app.put("/channels/:kind", async (c) => {
      const kind = kindOf(c);
      if (!kind) return fail(c, 404, "Unknown channel");
      addAudit(c, { fields: { channel: kind } });
      if (damaged()) return fail(c, 503, DAMAGED);
      const result = await channels.update(kind, await jsonBody(c));
      if ("errors" in result) return fail(c, 400, "Invalid channel settings", result.errors);
      // Field names only, never values (a token is just "token").
      if (result.changed.length) addAudit(c, { fields: { changed: result.changed.sort().join(", ") } });
      return c.json(result.view);
    });
    app.delete("/channels/:kind", async (c) => {
      const kind = kindOf(c);
      if (!kind) return fail(c, 404, "Unknown channel");
      addAudit(c, { fields: { channel: kind } });
      if (damaged()) return fail(c, 503, DAMAGED);
      return c.json(await channels.remove(kind));
    });
    app.post("/channels/:kind/test", async (c) => {
      const kind = kindOf(c);
      if (!kind) return fail(c, 404, "Unknown channel");
      addAudit(c, { fields: { channel: kind } });
      if (!channels.allowTest(kind)) return fail(c, 429, "Too many tests; wait a few seconds");
      const r = await channels.test(kind);
      if (r.missing) return fail(c, 409, `Fill in ${r.missing.map((m) => m.replace(/^secrets\./, "")).join(", ")} first`);
      // 502 so a failed test reads as one in the activity log; `detail` is fixed-form (`HTTP 401`).
      if (!r.ok) return fail(c, 502, `failed: ${r.detail ?? "error"}`);
      return c.json({ ok: true, view: channels.view() });
    });
    // The outage ping's URL is a secret: it is written here and only ever read back as set or not.
    app.put("/ping", async (c) => {
      if (damaged()) return fail(c, 503, DAMAGED);
      const result = await channels.updatePing(await jsonBody(c));
      if ("errors" in result) return fail(c, 400, "Invalid ping settings", result.errors);
      if (result.changed.length) addAudit(c, { fields: { changed: result.changed.sort().join(", ") } });
      return c.json(result.view);
    });
    app.post("/ping/test", async (c) => {
      if (damaged()) return fail(c, 503, DAMAGED);
      if (!channels.data.ping.secrets.url) return fail(c, 409, "Set the URL first");
      if (!channels.allowTest("ping")) return fail(c, 429, "Too many tests; wait a few seconds");
      const r = await channels.testPing();
      if (!r.ok) return fail(c, 502, `failed: ${r.detail ?? "error"}`);
      return c.json({ ok: true, view: channels.view() });
    });
    app.post("/summary/test", async (c) => {
      if (!channels.data.summary.channels.length) return fail(c, 409, "Choose at least one channel for the summary first");
      if (!channels.allowTest("summary")) return fail(c, 429, "Too many tests; wait a few seconds");
      const r = await channels.sendSummary(true);
      if (!r.sent.length && r.failed.length) return fail(c, 502, `failed: ${r.failed.map((f) => `${f.kind} ${f.detail}`).join(", ")}`);
      if (!r.sent.length) return fail(c, 409, "None of the chosen channels is set up");
      return c.json({ ...r, view: channels.view() });
    });
  } else {
    app.all("/channels/*", (c) => fail(c, 503, "Notification channels are off"));
    app.all("/ping/*", (c) => fail(c, 503, "Notification channels are off"));
  }

  app.post("/test", async (c) => {
    const endpoint = endpointOf(await jsonBody(c));
    if (alerts.devices() === 0) return fail(c, 409, "No device has push notifications enabled");
    if (endpoint && !alerts.isSubscribed(endpoint)) return fail(c, 409, "This device is not subscribed; enable push first");
    return c.json(await alerts.test(endpoint ?? undefined));
  });

  return app;
}
