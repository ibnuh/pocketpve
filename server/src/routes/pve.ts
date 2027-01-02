import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv, Ctx, Deps } from "../http.ts";
import { CSRF_HEADER, CSRF_VALUE, fail, failFrom } from "../http.ts";
import type { Host } from "../hosts.ts";
import type { PveResult } from "../pve.ts";
import { backupJobRefusal, canonicalQuery, encodePvePath, guardDecision, haRuleRefusal, isOutboundRead, mergeParams, parsePvePath, toForm } from "../pvepath.ts";
import { describePve } from "../activity/describe.ts";
import { addAudit } from "../activity/middleware.ts";
import { asUpid } from "../activity/redact.ts";
import { createNetGuard, isNetIfaceWrite, isSdnSubnetWrite, type NetGuard } from "../netguard.ts";
import type { Agents } from "../agents/service.ts";
import { diskRefusal, haGroupRefusal } from "../diskguard.ts";
import { affinityRefusal } from "../haguard.ts";
import { createPolled, sharedJson } from "../answer.ts";

const PREFIX = "/api/pve/";
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const RESOURCES_TTL_MS = 1500;
/** The lists every open app polls, and what names a row in them: each is answered by what changed. */
const POLLED: Readonly<Record<string, string>> = { "cluster/resources": "id", "cluster/tasks": "upid" };
/** Response header carrying PVE's top-level `changes`: base64 of its UTF-8 text. */
export const CHANGES_HEADER = "X-PVE-Changes";
/** Set to "1" when the text in CHANGES_HEADER was cut short. */
export const CHANGES_TRUNCATED_HEADER = "X-PVE-Changes-Truncated";
/** Response header carrying PVE's top-level `total`: how many rows a paged list has. */
export const TOTAL_HEADER = "X-PVE-Total";
/**
 * UTF-8 bytes of `changes` that fit the header (base64 makes 6 KiB into 8 KiB). Node clients
 * (the Vite proxy, undici) reject response headers over 16 KiB in total and nginx's default
 * proxy buffer is 4-8 KiB, so a longer diff is cut rather than turned into a 502.
 */
export const MAX_CHANGES_BYTES = 6 * 1024;

/** The header values for `changes`: cut on a character boundary when it is too long. */
export function changesHeaders(changes: string): Record<string, string> {
  let bytes = Buffer.from(changes, "utf8");
  if (bytes.length <= MAX_CHANGES_BYTES) return { [CHANGES_HEADER]: bytes.toString("base64") };
  let end = MAX_CHANGES_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--; // never split a multi-byte character
  bytes = bytes.subarray(0, end);
  return { [CHANGES_HEADER]: bytes.toString("base64"), [CHANGES_TRUNCATED_HEADER]: "1" };
}

/** What PVE sends next to `data`, as headers. */
function setHeaders(c: Ctx, result: PveResult): void {
  if (result.changes !== undefined) for (const [k, v] of Object.entries(changesHeaders(result.changes))) c.header(k, v);
  if (result.total !== undefined) c.header(TOTAL_HEADER, String(result.total));
}

function reply(c: Ctx, result: PveResult) {
  // A write that started a task: the activity log links to it. Only a UPID-shaped string is
  // ever taken from a response (others carry tickets and secrets).
  const upid = c.req.method !== "GET" ? asUpid(result.data) : undefined;
  if (upid) addAudit(c, { upid });
  setHeaders(c, result);
  // Serialised and compressed once: a shared (cached) answer is sent to many clients.
  return sharedJson(c, result, result.data, result.status);
}

/**
 * `agents`: the checks for agent tokens (scope, limits, approval); absent in tests without them.
 * `configWritten` hears of every write to a guest's config, also a failed one.
 */
export function pveRoutes({ config }: Deps, agents?: Agents, configWritten?: (hostId: string, type: "qemu" | "lxc", vmid: number) => void) {
  const app = new Hono<AppEnv>();
  // The last cluster/resources answer per host, for the guest names in the activity log.
  const lastResources = new WeakMap<Host, PveResult>();
  // The management-interface lookup is per host too (and cached per node inside).
  const netGuards = new WeakMap<Host, NetGuard>();
  const netGuard = (host: Host) => {
    let g = netGuards.get(host);
    if (!g) netGuards.set(host, (g = createNetGuard(host.pve, host.config.pveUrl)));
    return g;
  };

  /** A guest's name and type from the last cluster/resources answer, for the activity log. */
  function guestInfo(host: Host, vmid: number): { name?: string; type?: "qemu" | "lxc" } {
    const data = lastResources.get(host)?.data;
    if (!Array.isArray(data)) return {};
    const row = (data as { vmid?: unknown; name?: unknown; type?: unknown }[]).find((r) => r?.vmid === vmid && (r.type === "qemu" || r.type === "lxc"));
    if (!row) return {};
    return { ...(typeof row.name === "string" ? { name: row.name.slice(0, 64) } : {}), type: row.type as "qemu" | "lxc" };
  }

  const polled = new WeakMap<Host, Map<string, ReturnType<typeof createPolled>>>();
  /** A read as its answer. What a polled list is compared with is the host's own, and read for this request. */
  function replyRead(c: Ctx, path: string, query: string, result: PveResult) {
    const key = query ? undefined : POLLED[path];
    if (key === undefined || result.status !== 200) return reply(c, result);
    let routes = polled.get(c.var.host);
    if (!routes) polled.set(c.var.host, (routes = new Map()));
    let answer = routes.get(path);
    if (!answer) routes.set(path, (answer = createPolled(key)));
    setHeaders(c, result);
    return answer(c, result.data);
  }

  /** GETs share the host's read cache: identical concurrent GETs make one request, and cluster/resources is reused for 1.5 s. */
  async function get(host: Host, target: string, isResources: boolean): Promise<PveResult> {
    const result = await host.pve.request("GET", target, { maxAgeMs: isResources ? RESOURCES_TTL_MS : 0 });
    if (isResources) lastResources.set(host, result);
    return result;
  }

  async function write(host: Host, segments: string[], method: string, target: string, form?: string): Promise<PveResult> {
    try {
      return await host.pve.request(method, target, form === undefined ? undefined : { form });
    } finally {
      const [root, , type, vmid, leaf] = segments;
      if (root === "nodes" && (type === "qemu" || type === "lxc") && leaf === "config" && segments.length === 5) configWritten?.(host.id, type, Number(vmid));
    }
  }

  app.all("/*", async (c) => {
    const { host } = c.var;
    const { pve } = host;
    const method = c.req.method;
    if (!METHODS.has(method)) return fail(c, 405, "Method not allowed");

    // Work from the raw request target: a parsed URL would already have collapsed `..`.
    const rawUrl = c.env?.incoming?.url ?? c.req.url.replace(/^[a-z]+:\/\/[^/]+/i, "");
    const q = rawUrl.indexOf("?");
    const rawPath = q < 0 ? rawUrl : rawUrl.slice(0, q);
    const rawQuery = q < 0 ? "" : rawUrl.slice(q + 1);
    const segments = rawPath.startsWith(PREFIX) ? parsePvePath(rawPath.slice(PREFIX.length)) : null;
    if (!segments) return fail(c, 400, "Invalid Proxmox API path");
    // No ";": PVE splits parameters on it as well as on "&", which URLSearchParams (and so the
    // guard below) does not. Encoded as %3B it is just a character.
    if (!/^[A-Za-z0-9._~!$&'()*+,=:@/?%-]*$/.test(rawQuery)) return fail(c, 400, "Invalid query string");
    // Written anew from here on, so that PVE cannot read it differently than the guards do: of
    // `a=b=c` URLSearchParams takes `b=c`, and PVE only `b`.
    const query = canonicalQuery(rawQuery);

    const path = encodePvePath(segments);
    const target = query ? `${path}?${query}` : path;

    const agent = agents?.agentOf(c);
    try {
      if (method === "GET") {
        if (isOutboundRead(segments)) {
          if (config.readOnly) return fail(c, 403, "PocketPVE is in read-only mode");
          // Not a harmless read: an image or link on a page of the same site (another service on
          // the same domain) carries the session cookie, and would aim the node at an address.
          if (!agent && c.req.header(CSRF_HEADER) !== CSRF_VALUE) return fail(c, 403, "Missing X-Requested-With header");
        }
        if (agent && agents) {
          // The checks see the parameters exactly as PVE will.
          const params = mergeParams("", query);
          if (typeof params === "string") return fail(c, 400, params);
          const refusal = await agents.checkPve(c, agent, method, segments, params, null);
          if (refusal) return fail(c, 403, refusal);
          const result = await get(host, target, path === "cluster/resources");
          const data = await agents.filterPve(c, agent, segments, result.data);
          // Without the headers: PVE's `total` counts the rows left out here too.
          if (data !== result.data) return c.json(data as object, result.status as ContentfulStatusCode);
          return replyRead(c, path, query, result);
        }
        // Some GETs are refused too (the guest agent's `file-read`).
        const refusal = guardDecision({ method, segments, readOnly: config.readOnly, protectedVmids: host.config.protectedVmids });
        if (refusal) return fail(c, 403, refusal);
        return replyRead(c, path, query, await get(host, target, path === "cluster/resources"));
      }

      let body: unknown;
      const text = await c.req.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          return fail(c, 400, "Request body must be JSON");
        }
      }
      let form: string;
      try {
        form = toForm(body);
      } catch (e) {
        return fail(c, 400, (e as Error).message);
      }

      // PVE reads parameters from the query string as well, so the guard has to see both.
      const params = mergeParams(form, query);
      if (typeof params === "string") return fail(c, 400, params);
      const described = describePve(method, segments, params);
      if (described.guest) {
        let info = guestInfo(host, described.guest.vmid);
        // A vzdump names no guest type: read the list once, or a container is logged as a VM.
        if (!info.type && described.action === "backup.create") {
          await get(host, "cluster/resources", true).catch(() => {});
          info = guestInfo(host, described.guest.vmid);
        }
        described.guest = { ...described.guest, ...(info.type ? { type: info.type } : {}), ...(info.name ? { name: info.name } : {}) };
      }
      addAudit(c, { ...described, method, path: path.slice(0, 200) });
      // An agent token: forbidden paths, scope and guest limits first (refusals are logged too).
      if (agent && agents) {
        const refusal = await agents.checkPve(c, agent, method, segments, params, described.action);
        if (refusal) return fail(c, 403, refusal);
      }
      const refusal = guardDecision({
        method,
        segments,
        body: params,
        readOnly: config.readOnly,
        protectedVmids: host.config.protectedVmids,
        allowAccessWrites: config.allowAccessWrites,
      });
      if (refusal) return fail(c, 403, refusal);
      // Never cut a host off: the interface with its management IP stays as it is.
      if (isNetIfaceWrite(method, segments)) {
        const netRefusal = await netGuard(host).check(method, segments, params);
        if (netRefusal) return fail(c, 403, netRefusal);
      }
      if (isSdnSubnetWrite(method, segments)) {
        const sdnRefusal = await netGuard(host).checkSubnet(segments, params);
        if (sdnRefusal) return fail(c, 403, sdnRefusal);
      }
      const disk = await diskRefusal(pve, host.config.protectedVmids, method, segments, params);
      if (disk) return fail(c, 403, disk);
      const haGroup = await haGroupRefusal(pve, host.config.protectedVmids, method, segments);
      if (haGroup) return fail(c, 403, haGroup);
      const haRule = await haRuleRefusal(pve, host.config.protectedVmids, method, segments);
      if (haRule) return fail(c, 403, haRule);
      const { protectedVmids } = host.config;
      if (protectedVmids.length) {
        const along = await affinityRefusal(pve, (id) => !protectedVmids.includes(id), method, segments, params, "PROTECTED_VMIDS");
        if (along) return fail(c, 403, along);
      }
      const job = await backupJobRefusal(pve, host.config.protectedVmids, method, segments, params);
      if (job) return fail(c, 403, job);
      // Every guard passed: a risky agent request now waits for the owner (202), and an approved
      // one must be exactly the stored request, run once.
      if (agent && agents) {
        const held = await agents.holdPve(c, agent, { method, target: rawUrl, body: text, described, params });
        if (held) {
          if (held.status === 202) c.set("audit", {}); // logged as an approval request, not as done
          return held;
        }
      }

      // PVE takes DELETE parameters from the query string only.
      if (method === "DELETE") {
        const all = [query, form].filter(Boolean).join("&");
        return reply(c, await write(host, segments, method, all ? `${path}?${all}` : path));
      }
      return reply(c, await write(host, segments, method, target, form));
    } catch (e) {
      return failFrom(c, e);
    }
  });

  return app;
}
