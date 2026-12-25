/**
 * The MCP endpoint (`POST /api/mcp`, Streamable HTTP, stateless, JSON answers), for an agent
 * token. Every tool is a thin wrapper over the REST API: it sends an internal request as the
 * same token (agents.dispatch), so scopes, host and guest limits, the Proxmox guards and the
 * approval flow apply exactly as they do to a REST call. There is no tool that runs a command
 * or opens a console or shell, and none can be added through a parameter.
 */
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HOST_HEADER } from "../hosts.ts";
import type { AppEnv, Deps } from "../http.ts";
import { fail } from "../http.ts";
import { taskGuest } from "./policy.ts";
import { INTERNAL_ORIGIN, type AgentPrincipal, type Agents } from "./service.ts";

export const MCP_SERVER_NAME = "pocketpve";

/** Lines of a task log asked for at a time, and how many such pages at most. */
const LOG_PAGE = 5000;
const LOG_MAX_PAGES = 200;
/** Most ERROR and WARN lines given from the part of a task log that was left out. */
const LOG_MAX_PROBLEMS = 50;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a tool's REST call came back with. */
type Answer = { ok: true; status: number; data: unknown } | { ok: false; status: number; message: string; data?: unknown };

class ToolError extends Error {}

const text = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }],
});
const errorResult = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

const pending = (data: Json): CallToolResult => ({
  content: [
    {
      type: "text",
      text:
        `Waiting for owner approval (id ${String(data.approvalId)}). The owner was notified and must approve this in PocketPVE ` +
        `before it runs. Call approval_status with id "${String(data.approvalId)}" (optionally wait up to 60 s) to get the result.`,
    },
  ],
  structuredContent: { approvalId: data.approvalId, status: "pending", expiresAt: data.expiresAt },
});

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The tools, for one token; built per request (a stateless transport is single-use). */
export function buildMcpServer(agents: Agents, principal: AgentPrincipal): McpServer {
  const call = async (method: string, path: string, opts: { host?: string | undefined; body?: Json } = {}): Promise<Answer> => {
    const req = new Request(`${INTERNAL_ORIGIN}${path}`, {
      method,
      headers: { ...(opts.host ? { [HOST_HEADER]: opts.host } : {}), ...(opts.body ? { "content-type": "application/json" } : {}) },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    });
    const res = await agents.dispatch(req, { tokenId: principal.token.id, ip: principal.ip });
    const data = (await res.json().catch(() => null)) as unknown;
    if (res.ok) return { ok: true, status: res.status, data };
    const message = isRecord(data) && typeof data.message === "string" ? data.message : `HTTP ${res.status}`;
    return { ok: false, status: res.status, message, data };
  };
  /** A read: the data, or a ToolError with the server's message. */
  const read = async (path: string, host?: string): Promise<unknown> => {
    const a = await call("GET", path, { host });
    if (!a.ok) throw new ToolError(`${a.message} (HTTP ${a.status})`);
    return a.data;
  };
  /** A write: the result, "waiting for approval", or the refusal. */
  const write = async (method: string, path: string, host: string | undefined, body: Json | undefined, done: (data: unknown) => unknown): Promise<CallToolResult> => {
    const a = await call(method, path, { host, ...(body ? { body } : {}) });
    if (!a.ok) return errorResult(`Refused or failed: ${a.message} (HTTP ${a.status})`);
    if (a.status === 202 && isRecord(a.data) && a.data.status === "pending") return pending(a.data);
    return text(done(a.data));
  };
  const tool = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    readOnly: boolean,
    fn: (args: z.infer<z.ZodObject<T>>) => Promise<CallToolResult>,
  ) =>
    server.registerTool(
      name,
      { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: false } },
      (async (args: z.infer<z.ZodObject<T>>) => {
        try {
          return await fn(args);
        } catch (e) {
          if (e instanceof ToolError) return errorResult(e.message);
          return errorResult(`Internal error: ${(e as Error).message}`);
        }
      }) as never,
    );

  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: "1.0.0" },
    {
      instructions:
        "PocketPVE manages Proxmox VE hosts for its owner. Use list_hosts first; pass `host` to work on a host other than the first. " +
        "Guests are named by numeric `vmid`. Risky actions may answer 'waiting for owner approval': then poll approval_status; " +
        "never retry the action itself. There is no shell or command execution.",
    },
  );

  const host = z.string().max(64).optional().describe("Host id from list_hosts; defaults to the token's first host");
  const vmid = z.number().int().min(100).max(999_999_999).describe("Guest id (VMID)");

  let me: Json | null = null;
  const whoami = async (): Promise<Json> => (me ??= (await read("/api/agent/me")) as Json);
  const hostOf = async (h: string | undefined): Promise<string> => {
    if (h) return h;
    const list = (await whoami()).hosts;
    const first = Array.isArray(list) && isRecord(list[0]) ? String(list[0].id) : "";
    if (!first) throw new ToolError("This token may not use any host");
    return first;
  };
  /** A guest's node and type, from cluster/resources. */
  const locate = async (h: string, id: number): Promise<{ node: string; type: "qemu" | "lxc"; name: string; status: string }> => {
    const rows = await read("/api/pve/cluster/resources?type=vm", h);
    const row = Array.isArray(rows) ? rows.find((r) => isRecord(r) && r.vmid === id) : undefined;
    if (!isRecord(row)) throw new ToolError(`Guest ${id} was not found on host ${h} (or this token may not see it)`);
    return { node: String(row.node), type: row.type === "lxc" ? "lxc" : "qemu", name: String(row.name ?? ""), status: String(row.status ?? "") };
  };
  const enc = encodeURIComponent;

  tool("list_hosts", "List the Proxmox hosts this token may use, with their nodes and whether each node is online.", {}, true, async () => {
    const hosts = ((await whoami()).hosts ?? []) as Json[];
    const out = [];
    for (const h of hosts) {
      const nodes = await read("/api/pve/nodes", String(h.id)).catch((e: Error) => ({ error: e.message }));
      out.push({
        id: h.id,
        name: h.name,
        nodes: Array.isArray(nodes) ? nodes.filter(isRecord).map((n) => ({ node: n.node, status: n.status, uptime: n.uptime })) : nodes,
      });
    }
    return text({ hosts: out });
  });

  tool(
    "list_guests",
    "List the VMs and containers on a host, with status, CPU and memory use. Optional filters: status, type, tag, and a name/id search.",
    {
      host,
      status: z.enum(["running", "stopped", "paused"]).optional().describe("Only guests in this state"),
      type: z.enum(["qemu", "lxc"]).optional().describe("qemu = VM, lxc = container"),
      tag: z.string().max(64).optional().describe("Only guests with this Proxmox tag"),
      search: z.string().max(64).optional().describe("Part of the name or the id"),
    },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const rows = (await read("/api/pve/cluster/resources?type=vm", h)) as Json[];
      const q = a.search?.toLowerCase();
      const guests = rows
        .filter(isRecord)
        .filter((r) => r.type === "qemu" || r.type === "lxc")
        .filter((r) => !a.status || r.status === a.status)
        .filter((r) => !a.type || r.type === a.type)
        .filter((r) => !a.tag || String(r.tags ?? "").split(/[;,\s]+/).includes(a.tag))
        .filter((r) => !q || String(r.name ?? "").toLowerCase().includes(q) || String(r.vmid).includes(q))
        .map((r) => ({
          vmid: r.vmid,
          name: r.name,
          type: r.type,
          node: r.node,
          status: r.status,
          tags: r.tags || undefined,
          cpuPct: num(r.cpu) !== null ? round(num(r.cpu)! * 100) : undefined,
          memUsedBytes: r.mem,
          memMaxBytes: r.maxmem,
          uptimeS: r.uptime,
          template: r.template ? true : undefined,
        }))
        .sort((x, y) => Number(x.vmid) - Number(y.vmid));
      return text({ host: h, count: guests.length, guests });
    },
  );

  tool("guest_status", "Current status of one guest: state, uptime, CPU, memory, disk and network counters, and HA state.", { host, vmid }, true, async (a) => {
    const h = await hostOf(a.host);
    const g = await locate(h, a.vmid);
    const s = (await read(`/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/status/current`, h)) as Json;
    return text({
      host: h,
      node: g.node,
      vmid: a.vmid,
      type: g.type,
      name: s.name ?? g.name,
      status: s.status,
      qmpstatus: s.qmpstatus,
      uptimeS: s.uptime,
      cpus: s.cpus,
      cpuPct: num(s.cpu) !== null ? round(num(s.cpu)! * 100) : undefined,
      memUsedBytes: s.mem,
      memMaxBytes: s.maxmem,
      diskMaxBytes: s.maxdisk,
      netInBytes: s.netin,
      netOutBytes: s.netout,
      ha: s.ha,
      lock: s.lock,
      tags: s.tags,
    });
  });

  tool(
    "guest_metrics",
    "Summary of a guest's CPU, memory, network and disk IO over the last hour, day or week (average and peak).",
    { host, vmid, timeframe: z.enum(["hour", "day", "week"]).default("hour").describe("Window to summarise") },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const g = await locate(h, a.vmid);
      const rrd = async (cf: "AVERAGE" | "MAX") =>
        ((await read(`/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/rrddata?timeframe=${a.timeframe}&cf=${cf}`, h)) as Json[]).filter(isRecord);
      // A week's rows each average half an hour, which hides the peaks: those come from the MAX
      // rows. Without them the answer still holds, with the peaks of the averages.
      const [rows, maxRows] = await Promise.all([rrd("AVERAGE"), a.timeframe === "week" ? rrd("MAX").catch(() => []) : []]);
      const values = (from: Json[], key: string) => from.map((r) => num(r[key])).filter((x): x is number => x !== null);
      const stat = (key: string, scale = 1) => {
        const xs = values(rows, key);
        if (!xs.length) return null;
        return { avg: round((xs.reduce((s, x) => s + x, 0) / xs.length) * scale, 2), max: round(Math.max(...xs, ...values(maxRows, key)) * scale, 2) };
      };
      const maxmem = rows.map((r) => num(r.maxmem)).find((x) => x !== null) ?? null;
      return text({
        host: h,
        vmid: a.vmid,
        name: g.name,
        timeframe: a.timeframe,
        samples: rows.length,
        cpuPct: stat("cpu", 100),
        memUsedBytes: stat("mem"),
        memMaxBytes: maxmem,
        netInBytesPerS: stat("netin"),
        netOutBytesPerS: stat("netout"),
        diskReadBytesPerS: stat("diskread"),
        diskWriteBytesPerS: stat("diskwrite"),
      });
    },
  );

  tool(
    "list_tasks",
    "Recent Proxmox tasks (backups, starts, migrations ...) on a host, newest first, with their status. Use task_log for one task's output.",
    {
      host,
      vmid: vmid.optional().describe("Only tasks of this guest"),
      failedOnly: z.boolean().optional().describe("Only tasks that ended with an error"),
      limit: z.number().int().min(1).max(200).default(25),
    },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const rows = ((await read("/api/pve/cluster/tasks", h)) as Json[]).filter(isRecord);
      const tasks = rows
        .filter((t) => a.vmid === undefined || taskGuest(t.id) === a.vmid)
        .filter((t) => !a.failedOnly || (typeof t.status === "string" && t.status !== "OK" && t.endtime))
        .sort((x, y) => Number(y.starttime ?? 0) - Number(x.starttime ?? 0))
        .slice(0, a.limit)
        .map((t) => ({ upid: t.upid, type: t.type, id: t.id || undefined, node: t.node, user: t.user, status: t.status ?? "running", start: t.starttime, end: t.endtime }));
      return text({ host: h, tasks });
    },
  );

  tool(
    "task_log",
    "The status and the last log lines of one task, plus earlier ERROR and WARN lines, by UPID (from list_tasks or from an action's result).",
    { host, upid: z.string().regex(/^UPID:[^\s/]{1,400}$/).describe("Task id, starting with UPID:"), limit: z.number().int().min(1).max(1000).default(200) },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const node = a.upid.split(":")[1] ?? "";
      const base = `/api/pve/nodes/${enc(node)}/tasks/${enc(a.upid)}`;
      const status = (await read(`${base}/status`, h)) as Json;
      // Proxmox pages a log from its start: read to the end, keeping only the last lines.
      let lines: string[] = [];
      let total = 0;
      let complete = false;
      // A backup of many guests ends with only "job errors": the reason is right after the guest that
      // failed. The first ones of each kind, one over the limit to know that there are more.
      const errors: { n: number; t: string }[] = [];
      const warnings: { n: number; t: string }[] = [];
      for (let page = 0; page < LOG_MAX_PAGES && !complete; page++) {
        const rows = ((await read(`${base}/log?start=${total}&limit=${LOG_PAGE}`, h)) as Json[]).filter(isRecord);
        const fresh = rows.filter((l) => Number(l.n) > total);
        if (fresh.length) total = Number(fresh.at(-1)!.n);
        for (const l of fresh) {
          const t = String(l.t ?? "");
          const list = t.startsWith("ERROR") ? errors : t.startsWith("WARN") ? warnings : null;
          if (list && list.length <= LOG_MAX_PROBLEMS) list.push({ n: Number(l.n), t });
        }
        lines = [...lines, ...fresh.map((l) => String(l.t ?? ""))].slice(-a.limit);
        complete = rows.length < LOG_PAGE || !fresh.length;
      }
      const omitted = total - lines.length;
      const problems = [...errors, ...warnings].filter((l) => l.n <= omitted);
      const listed = problems.slice(0, LOG_MAX_PROBLEMS).sort((x, y) => x.n - y.n);
      return text({
        host: h,
        upid: a.upid,
        status: status.status,
        exitstatus: status.exitstatus,
        type: status.type,
        totalLines: total,
        ...(omitted > 0 ? { omittedLines: omitted, note: `The first ${omitted} lines were left out.` } : {}),
        ...(complete ? {} : { note: `The log goes on past line ${total}; these are not its last lines.` }),
        ...(listed.length ? { earlierProblems: listed.map((l) => `${l.n}: ${l.t}`) } : {}),
        ...(problems.length > listed.length ? { moreEarlierProblems: true } : {}),
        lines,
      });
    },
  );

  tool(
    "list_alerts",
    "PocketPVE alerts: open ones (need attention), acknowledged and snoozed ones. Each has an id for ack_alert / snooze_alert.",
    { host: z.string().max(64).optional().describe("Only alerts of this host") },
    true,
    async (a) => {
      const data = (await read("/api/alerts")) as Json;
      const pick = (list: unknown) =>
        (Array.isArray(list) ? list : [])
          .filter(isRecord)
          .filter((x) => !a.host || x.host === a.host)
          .map((x) => ({ id: x.id, severity: x.severity, title: x.title, body: x.body, host: x.host, firstSeen: x.firstSeen, snoozedUntil: x.snoozedUntil ?? undefined }));
      return text({ open: pick(data.open), acknowledged: pick(data.acknowledged), snoozed: pick(data.snoozed) });
    },
  );

  const alertId = z.string().min(1).max(2000).describe("Alert id from list_alerts");
  tool("ack_alert", "Acknowledge an alert: it stops counting and pushing until it escalates.", { id: alertId }, false, async (a) =>
    write("POST", "/api/alerts/ack", undefined, { id: a.id }, (d) => ({ acknowledged: isRecord(d) ? d.title : true })),
  );
  tool(
    "snooze_alert",
    "Snooze an alert for 1h, 8h, 1d or 1w; it comes back if still open then.",
    { id: alertId, duration: z.enum(["1h", "8h", "1d", "1w"]) },
    false,
    async (a) => write("POST", "/api/alerts/snooze", undefined, { id: a.id, duration: a.duration }, (d) => ({ snoozed: isRecord(d) ? d.title : true, until: isRecord(d) ? d.snoozedUntil : undefined })),
  );

  const power = (name: string, action: "start" | "shutdown" | "reboot" | "stop", description: string) =>
    tool(name, description, { host, vmid }, false, async (a) => {
      const h = await hostOf(a.host);
      const g = await locate(h, a.vmid);
      return write("POST", `/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/status/${action}`, h, undefined, (upid) => ({
        started: `${action} ${g.type === "lxc" ? "CT" : "VM"} ${a.vmid} ${g.name}`.trim(),
        upid,
        next: "Call task_log with this upid to follow it.",
      }));
    });
  power("start_guest", "start", "Start a stopped guest. Returns the task UPID, or 'waiting for owner approval'.");
  power("shutdown_guest", "shutdown", "Cleanly shut a guest down (ACPI / init). Usually needs the owner's approval.");
  power("reboot_guest", "reboot", "Reboot a guest cleanly. Usually needs the owner's approval.");
  power("stop_guest", "stop", "Hard stop a guest (like pulling the plug). Needs the admin scope and usually the owner's approval; prefer shutdown_guest.");

  const snapName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{1,39}$/).describe("Snapshot name: a letter, then letters, digits, _ or -");
  tool(
    "create_snapshot",
    "Take a snapshot of a guest.",
    { host, vmid, name: snapName, description: z.string().max(500).optional() },
    false,
    async (a) => {
      const h = await hostOf(a.host);
      const g = await locate(h, a.vmid);
      return write("POST", `/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/snapshot`, h, { snapname: a.name, ...(a.description ? { description: a.description } : {}) }, (upid) => ({ upid }));
    },
  );
  tool("list_snapshots", "List a guest's snapshots (name, time, description, parent).", { host, vmid }, true, async (a) => {
    const h = await hostOf(a.host);
    const g = await locate(h, a.vmid);
    const rows = ((await read(`/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/snapshot`, h)) as Json[]).filter(isRecord);
    return text({ vmid: a.vmid, snapshots: rows.map((s) => ({ name: s.name, time: s.snaptime, description: s.description || undefined, parent: s.parent, vmstate: s.vmstate ? true : undefined })) });
  });
  tool(
    "rollback_snapshot",
    "Roll a guest back to a snapshot. Everything since that snapshot is lost. Needs the admin scope and usually the owner's approval.",
    { host, vmid, name: snapName },
    false,
    async (a) => {
      const h = await hostOf(a.host);
      const g = await locate(h, a.vmid);
      return write("POST", `/api/pve/nodes/${enc(g.node)}/${g.type}/${a.vmid}/snapshot/${enc(a.name)}/rollback`, h, undefined, (upid) => ({ upid }));
    },
  );

  tool(
    "backup_guest",
    "Back a guest up now (vzdump, snapshot mode, keeps older backups). Optional target storage; else the node's default.",
    { host, vmid, storage: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/).optional().describe("Backup storage id (see list_backups / storage_status)") },
    false,
    async (a) => {
      const h = await hostOf(a.host);
      const g = await locate(h, a.vmid);
      return write("POST", `/api/pve/nodes/${enc(g.node)}/vzdump`, h, { vmid: String(a.vmid), mode: "snapshot", remove: 0, ...(a.storage ? { storage: a.storage } : {}) }, (upid) => ({ upid }));
    },
  );

  tool(
    "list_backups",
    "List backup archives on the host's backup storages, optionally for one guest, newest first. " +
      "Storages that could not be read are named in `unreadable`: their archives are missing from the answer.",
    { host, vmid: vmid.optional(), storage: z.string().max(100).optional().describe("Only this storage") },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const nodes = ((await read("/api/pve/nodes", h)) as Json[]).filter(isRecord).filter((n) => n.status === "online");
      const out: Json[] = [];
      const seen = new Set<string>();
      let unreadable: { node: string; storage: string; shared: boolean; error: string }[] = [];
      for (const n of nodes) {
        const node = String(n.node);
        const storages = ((await read(`/api/pve/nodes/${enc(node)}/storage?content=backup`, h)) as Json[]).filter(isRecord).filter((s) => s.active !== 0);
        for (const s of storages) {
          const id = String(s.storage);
          if ((a.storage && id !== a.storage) || (s.shared && seen.has(id))) continue;
          let rows: Json[];
          try {
            rows = (await read(`/api/pve/nodes/${enc(node)}/storage/${enc(id)}/content?content=backup${a.vmid ? `&vmid=${a.vmid}` : ""}`, h)) as Json[];
          } catch (e) {
            unreadable.push({ node, storage: id, shared: !!s.shared, error: (e as Error).message });
            continue;
          }
          if (s.shared) {
            seen.add(id);
            // Another node could not read it, this one did.
            unreadable = unreadable.filter((u) => !(u.shared && u.storage === id));
          }
          for (const r of rows.filter(isRecord)) out.push({ volid: r.volid, storage: id, node, vmid: r.vmid, sizeBytes: r.size, ctime: r.ctime, protected: r.protected ? true : undefined, notes: r.notes || undefined });
        }
      }
      out.sort((x, y) => Number(y.ctime ?? 0) - Number(x.ctime ?? 0));
      return text({
        host: h,
        count: out.length,
        ...(unreadable.length ? { unreadable: unreadable.map(({ shared: _, ...u }) => u) } : {}),
        backups: out.slice(0, 200),
      });
    },
  );

  tool(
    "storage_status",
    "Every active storage on a host: used and total bytes, and a fill forecast (growth per day, days until 90 % and 100 % full).",
    { host },
    true,
    async (a) => {
      const h = await hostOf(a.host);
      const data = (await read("/api/forecast/storage", h)) as Json;
      const list = (Array.isArray(data.storages) ? data.storages : []).filter(isRecord).map((s) => ({
        node: s.node,
        storage: s.storage,
        usedBytes: s.used,
        totalBytes: s.total,
        usedPct: num(s.used) !== null && num(s.total) ? round((num(s.used)! / num(s.total)!) * 100) : undefined,
        trend: s.trend,
        bytesPerDay: s.bytesPerDay,
        daysTo90: s.daysTo90,
        daysTo100: s.daysTo100,
      }));
      return text({ host: h, storages: list });
    },
  );

  tool("node_status", "A node's CPU, memory, root disk, load, uptime and versions.", { host, node: z.string().max(64).optional().describe("Node name; defaults to the first online node") }, true, async (a) => {
    const h = await hostOf(a.host);
    let node = a.node;
    if (!node) {
      const nodes = ((await read("/api/pve/nodes", h)) as Json[]).filter(isRecord);
      node = String((nodes.find((n) => n.status === "online") ?? nodes[0])?.node ?? "");
    }
    const s = (await read(`/api/pve/nodes/${enc(node)}/status`, h)) as Json;
    const mem = isRecord(s.memory) ? s.memory : {};
    const root = isRecord(s.rootfs) ? s.rootfs : {};
    return text({
      host: h,
      node,
      cpuPct: num(s.cpu) !== null ? round(num(s.cpu)! * 100) : undefined,
      cpus: isRecord(s.cpuinfo) ? s.cpuinfo.cpus : undefined,
      loadavg: s.loadavg,
      memUsedBytes: mem.used,
      memTotalBytes: mem.total,
      rootUsedBytes: root.used,
      rootTotalBytes: root.total,
      uptimeS: s.uptime,
      pveVersion: s.pveversion,
      kernel: isRecord(s["current-kernel"]) ? s["current-kernel"].release : s.kversion,
    });
  });

  tool(
    "approval_status",
    "The state of a request that waited for owner approval: pending, approved, executed (with the task UPID), failed, denied, expired or cancelled.",
    { id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe("The approval id"), wait: z.number().int().min(0).max(60).default(0).describe("Seconds to wait for a decision") },
    true,
    async (a) => {
      const d = (await read(`/api/agent/approvals/${a.id}?wait=${a.wait}`)) as Json;
      const result = isRecord(d.result) ? d.result : null;
      const next: Record<string, string> = {
        pending: "Still waiting for the owner. Call approval_status again later; do not repeat the action.",
        approved: "Approved and running now; call approval_status again in a moment.",
        executed: "Done. Follow the task with task_log.",
        failed: "Approved, but Proxmox refused or failed it.",
        denied: "The owner denied it. Do not retry without asking the owner.",
        expired: "Nobody decided in time; it will not run.",
        cancelled: "Its token was revoked; it will not run.",
      };
      return text({ id: d.id, status: d.status, summary: d.summary, upid: result?.upid, result, next: next[String(d.status)] });
    },
  );

  return server;
}

/** `POST /api/mcp`: one stateless MCP exchange; GET (an SSE stream) and DELETE are not offered. */
export function mcpRoutes(_deps: Deps, agents: Agents) {
  const app = new Hono<AppEnv>();
  app.post("/", async (c) => {
    const principal = agents.agentOf(c);
    if (!principal) return fail(c, 401, "MCP needs an agent token: Authorization: Bearer ppa_…");
    // One JSON-RPC message per request: a batch would run many tool calls for one charge
    // against the token's rate limit (tool calls are internal requests, never counted again).
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(await c.req.text());
    } catch {
      return c.json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: Invalid JSON" }, id: null }, 400);
    }
    if (Array.isArray(parsedBody))
      return c.json({ jsonrpc: "2.0", error: { code: -32600, message: "Batch requests are not supported" }, id: null }, 400);
    const server = buildMcpServer(agents, principal);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw, { parsedBody });
    } finally {
      void server.close().catch(() => {});
    }
  });
  app.on(["GET", "DELETE"], "/", (c) => c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless (POST only)" }, id: null }, 405));
  return app;
}
