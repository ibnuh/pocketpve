import { spawn } from "node:child_process";
import type { Pve } from "./pve.ts";
import { sshEnv } from "./sensors.ts";
import { sshArgs } from "./ssh.ts";

// Package updates inside running LXC containers, over SSH with `pct exec` on the host. What
// runs is fixed; the only variable is a container id taken from the host's own
// cluster/resources answer. Everything a container prints is untrusted.

/** A read is `apt-get -s`: it installs nothing and writes no package cache. */
const CACHELESS = "-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache=";

/** Runs inside the container. No single quotes: the whole script is one quoted word for the host's shell. */
const script = (refresh: boolean) =>
  [
    "export LC_ALL=C LANG=C",
    "if [ ! -e /etc/debian_version ] || ! command -v apt-get >/dev/null 2>&1; then",
    "echo @@unsupported",
    "else",
    ...(refresh ? ['timeout -k 5 150 apt-get -o APT::Update::Error-Mode=any update 2>&1; echo "@@update $?"'] : []),
    "[ -e /run/reboot-required ] && echo @@reboot",
    'for f in /var/lib/apt/lists/*_Packages*; do [ -e "$f" ] && { echo @@lists; break; }; done',
    'stat -c "@@stamp %Y" /var/lib/apt/periodic/update-success-stamp /var/lib/apt/periodic/update-stamp /var/lib/apt/lists/partial /var/lib/apt/lists 2>/dev/null',
    `echo @@simulate; timeout -k 5 40 apt-get -s ${CACHELESS} dist-upgrade 2>&1`,
    'echo "@@exit $?"',
    "fi",
    "echo @@end",
  ].join("\n");

export const LIST_SCRIPT = script(false);
export const CHECK_SCRIPT = script(true);
export const CT_UPGRADE_LABEL = "apt-get dist-upgrade";

export type CtOp = "list" | "check" | "upgrade";

/** One word for a POSIX shell. */
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Seconds the host allows a read, a little more than the limits inside the container add up to.
 * Those run in the container, which controls its own `sh` and `timeout`, and killing the local
 * ssh does not stop the command on the host.
 */
const HOST_LIMIT_S = { list: 50, check: 205 };

/**
 * The command for the host, as words that ssh joins with spaces and the host's shell parses
 * again, hence the quoting of the script. Throws for anything that is not a container id.
 */
export function pctCommand(vmid: number, op: CtOp): string[] {
  if (typeof vmid !== "number" || !Number.isSafeInteger(vmid) || vmid < 100 || vmid > 999_999_999) throw new Error("not a container id");
  const run =
    op === "upgrade"
      ? ["env", "LC_ALL=C.UTF-8", "apt-get", "dist-upgrade"]
      : ["sh", "-c", shellQuote(op === "check" ? CHECK_SCRIPT : LIST_SCRIPT)];
  // The upgrade is a terminal someone is watching: it takes as long as it takes.
  const limit = op === "upgrade" ? [] : ["timeout", "-k", "5", String(HOST_LIMIT_S[op])];
  return [...limit, "pct", "exec", String(vmid), "--", ...run];
}

export interface CtPackage {
  name: string;
  /** Installed version; null for a package the upgrade newly installs. */
  from: string | null;
  to: string;
  security: boolean;
}

export interface CtResult {
  /** `no-lists`: the container has never fetched package lists, so nothing can be said. */
  status: "ok" | "unsupported" | "no-lists" | "error";
  /** When this was read (epoch ms). */
  readAt: number;
  /** When the package lists were last fetched, as far as the container shows it. */
  listsAt: number | null;
  packages: CtPackage[];
  security: number;
  /** Names apt keeps back (held, phased, or needing a removal). */
  held: string[];
  removed: string[];
  rebootRequired: boolean;
  error?: string;
  /** The read worked, but `apt-get update` did not. */
  warning?: string;
}

export const MAX_OUTPUT = 1_000_000;
const MAX_PACKAGES = 2000;
const NAME = /^[a-z0-9][a-z0-9+.-]{0,127}(:[a-z0-9-]{1,32})?$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+:~-]{0,127}$/;
const KEPT_HEADERS = ["The following packages have been kept back:", "The following upgrades have been deferred due to phasing:"];

/** Without escape sequences and control characters, and not endlessly long. */
export const clean = (line: string) =>
  line
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, 2000);

const emptyResult = (status: CtResult["status"], now: number): CtResult => ({
  status,
  readAt: now,
  listsAt: null,
  packages: [],
  security: 0,
  held: [],
  removed: [],
  rebootRequired: false,
});

export const errorResult = (error: string, now: number): CtResult => ({ ...emptyResult("error", now), error: clean(error).slice(0, 300) });

/** apt's own complaints, the part worth showing. */
function complaint(lines: string[]): string {
  const errors = lines.filter((l) => l.startsWith("E: "));
  const picked = errors.length ? errors : lines.filter((l) => l.startsWith("W: "));
  return picked
    .slice(0, 2)
    .map((l) => l.slice(3))
    .join(" ")
    .slice(0, 300);
}

/** Parses the output of LIST_SCRIPT or CHECK_SCRIPT. */
export function parseCtReport(out: string, now: number): CtResult {
  const lines = out.split("\n").map((l) => clean(l));
  // The script's last line: without it the output was cut off.
  while (lines.length && lines.at(-1) === "") lines.pop();
  if (lines.at(-1) !== "@@end") return errorResult("The answer from the container was incomplete", now);
  if (lines.includes("@@unsupported")) return emptyResult("unsupported", now);

  const r = emptyResult("ok", now);
  const simulateAt = lines.indexOf("@@simulate");
  if (simulateAt < 0) return errorResult("The answer from the container was incomplete", now);
  const before = lines.slice(0, simulateAt);
  const simulated = lines.slice(simulateAt + 1);

  r.rebootRequired = before.includes("@@reboot");
  for (const l of before) {
    const stamp = /^@@stamp (\d{1,11})$/.exec(l);
    if (stamp) r.listsAt = Math.max(r.listsAt ?? 0, Number(stamp[1]) * 1000);
  }
  if (r.listsAt !== null) r.listsAt = Math.min(r.listsAt, now);
  const update = before.map((l) => /^@@update (\d+)$/.exec(l)).find(Boolean);
  if (update && update[1] !== "0")
    r.warning = `apt-get update failed${update[1] === "124" ? " (timed out)" : ""}. ${complaint(before)}`.trim();
  else if (update) r.listsAt = now;

  const exit = /^@@exit (\d+)$/.exec(simulated.findLast((l) => l.startsWith("@@exit ")) ?? "")?.[1];
  if (exit !== "0") {
    const why = complaint(simulated) || (exit === "124" ? "apt-get took too long" : "apt-get could not work out the upgrade");
    return { ...errorResult(why, now), ...(r.warning ? { warning: r.warning } : {}) };
  }
  if (!before.includes("@@lists")) return { ...r, status: "no-lists", listsAt: null };

  const seen = new Set<string>();
  let kept = false;
  for (const line of simulated) {
    if (KEPT_HEADERS.includes(line)) {
      kept = true;
      continue;
    }
    if (kept && line.startsWith("  ")) {
      for (const name of line.trim().split(/\s+/)) if (NAME.test(name) && r.held.length < MAX_PACKAGES) r.held.push(name);
      continue;
    }
    kept = false;
    const removed = /^(?:Remv|Purg) (\S+)/.exec(line)?.[1];
    if (removed && NAME.test(removed) && r.removed.length < MAX_PACKAGES) r.removed.push(removed);
    // A space has to end the version: with two groups that can both take the same characters, a
    // container's crafted output (a megabyte of long lines) held the server up for seconds.
    const m = /^Inst (\S+)(?: \[([^\]]*)\])? \(([^\s()]+)((?:\s[^()]*)?)\)/.exec(line);
    if (!m) continue;
    const [, name = "", from, to = "", origin = ""] = m;
    if (!NAME.test(name) || !VERSION.test(to) || (from !== undefined && !VERSION.test(from)) || seen.has(name)) continue;
    if (r.packages.length >= MAX_PACKAGES) break;
    seen.add(name);
    r.packages.push({ name, from: from ?? null, to, security: /-security\b|Debian-Security/i.test(origin) });
  }
  r.security = r.packages.filter((p) => p.security).length;
  r.packages.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
  return r;
}

export type CtRun = (target: string, port: number | null, command: string[], timeout: number) => Promise<string>;

export const runCt: CtRun = (target, port, command, timeout) =>
  new Promise((resolve, reject) => {
    // Fixed argv, no local shell: the target is validated in config and follows `--`.
    const child = spawn("ssh", sshArgs(target, port, command), { stdio: ["ignore", "pipe", "pipe"], env: sshEnv() });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A connection-sharing master may keep the pipes open after the ssh we started is gone.
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(error);
      else resolve(out);
    };
    const stop = (why: string) => {
      child.kill("SIGKILL");
      finish(new Error(why));
    };
    const timer = setTimeout(() => stop("The container did not answer in time"), timeout);
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      if (out.length > MAX_OUTPUT) stop("The container sent too much output");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 2000) err += d.toString("utf8");
    });
    child.on("error", (e) => finish(e));
    child.on("close", (code, signal) => {
      if (out.trimEnd().endsWith("@@end")) return finish(null);
      const said = clean(err.trim().split("\n").pop() ?? "");
      finish(new Error(said || `ssh exited with ${signal ?? code}`));
    });
  });

export interface Container {
  vmid: number;
  name: string;
  protected: boolean;
}

export interface CtList {
  /** False without SSH_TARGET, or when Proxmox does not say which node it is. */
  available: boolean;
  reason?: "no-ssh" | "no-node";
  /** The node behind SSH_TARGET, the only one `pct exec` reaches. */
  node: string | null;
  containers: (Container & { result: CtResult | null })[];
}

export interface CtUpdates {
  list(): Promise<CtList>;
  /** The running container `vmid` on the SSH node, from a fresh resources answer; null otherwise. */
  find(vmid: number): Promise<(Container & { node: string }) | null>;
  /** The cached result, or a simulated upgrade when there is none worth keeping. */
  read(ct: Container, fresh?: boolean): Promise<CtResult>;
  /** `apt-get update`, then the same simulated upgrade. */
  check(ct: Container): Promise<CtResult>;
  /** The argv after `ssh` for the upgrade terminal; null without SSH_TARGET. */
  upgradeArgs(vmid: number): string[] | null;
  invalidate(vmid: number): void;
}

export const READ_MAX_AGE_MS = 10 * 60_000;
/** ssh runs at once per host: apt inside containers is not free, and sshd limits sessions. */
export const CT_CONCURRENCY = 3;
/** One screen reads many containers at once: they share the answer, which stays current. */
const RESOURCES_MAX_AGE_MS = 1500;
const LIST_TIMEOUT_MS = 60_000;
const CHECK_TIMEOUT_MS = 210_000;

export function createLimit(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await work();
    } finally {
      // The slot goes straight to the next in line, so a newcomer cannot slip in between.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createCtUpdates(options: {
  target: string | null;
  port?: number | null;
  pve: Pve;
  protectedVmids: readonly number[];
  run?: CtRun;
  now?: () => number;
}): CtUpdates {
  const { target, port = null, pve, protectedVmids, run = runCt, now = Date.now } = options;
  const limit = createLimit(CT_CONCURRENCY);
  const cache = new Map<number, CtResult>();
  const inflight = new Map<number, { op: "list" | "check"; done: Promise<CtResult> }>();
  const generation = new Map<number, number>();

  async function running(): Promise<{ node: string; containers: Container[] } | null> {
    const node = await pve.localNode();
    const { data } = await pve.request("GET", "cluster/resources", { maxAgeMs: RESOURCES_MAX_AGE_MS });
    if (!node) return null;
    const containers = (Array.isArray(data) ? data.filter(isRecord) : [])
      .filter((r) => r.type === "lxc" && r.node === node && r.status === "running" && !r.template)
      .flatMap((r) => {
        const vmid = r.vmid;
        if (typeof vmid !== "number" || !Number.isSafeInteger(vmid) || vmid < 100) return [];
        const name = typeof r.name === "string" && r.name ? clean(r.name).slice(0, 64) : `CT ${vmid}`;
        return [{ vmid, name, protected: protectedVmids.includes(vmid) }];
      })
      .sort((a, b) => a.vmid - b.vmid);
    return { node, containers };
  }

  function start(vmid: number, op: "list" | "check"): Promise<CtResult> {
    const current = inflight.get(vmid);
    // A read is answered by whatever runs; a check only by a check.
    if (current && (op === "list" || current.op === "check")) return current.done;
    const gen = generation.get(vmid) ?? 0;
    const command = pctCommand(vmid, op);
    const after = current?.done ?? Promise.resolve();
    const done: Promise<CtResult> = after
      .then(() =>
        limit(async () => {
          try {
            return parseCtReport(await run(target!, port, command, op === "check" ? CHECK_TIMEOUT_MS : LIST_TIMEOUT_MS), now());
          } catch (e) {
            return errorResult((e as Error).message, now());
          }
        }),
      )
      .then((result) => {
        // One that started before invalidate() may describe the container before its upgrade.
        if ((generation.get(vmid) ?? 0) === gen) cache.set(vmid, result);
        if (inflight.get(vmid)?.done === done) inflight.delete(vmid);
        return result;
      });
    inflight.set(vmid, { op, done });
    return done;
  }

  return {
    async list() {
      if (!target) return { available: false, reason: "no-ssh", node: null, containers: [] };
      const found = await running();
      if (!found) return { available: false, reason: "no-node", node: null, containers: [] };
      const ids = new Set(found.containers.map((c) => c.vmid));
      for (const vmid of cache.keys()) if (!ids.has(vmid)) cache.delete(vmid);
      return { available: true, node: found.node, containers: found.containers.map((c) => ({ ...c, result: cache.get(c.vmid) ?? null })) };
    },
    async find(vmid) {
      if (!target) return null;
      const found = await running();
      const ct = found?.containers.find((c) => c.vmid === vmid);
      return ct ? { ...ct, node: found!.node } : null;
    },
    read(ct, fresh = false) {
      const hit = cache.get(ct.vmid);
      if (!fresh && hit && hit.status !== "error" && now() - hit.readAt < READ_MAX_AGE_MS && !inflight.has(ct.vmid)) return Promise.resolve(hit);
      return start(ct.vmid, "list");
    },
    check: (ct) => start(ct.vmid, "check"),
    upgradeArgs: (vmid) => (target ? pctCommand(vmid, "upgrade") : null),
    invalidate(vmid) {
      generation.set(vmid, (generation.get(vmid) ?? 0) + 1);
      cache.delete(vmid);
      inflight.delete(vmid);
    },
  };
}
