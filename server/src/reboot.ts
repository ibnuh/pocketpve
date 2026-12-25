import { spawn } from "node:child_process";
import type { Pve } from "./pve.ts";
import { sshEnv } from "./sensors.ts";
import { sshArgs } from "./ssh.ts";

// "Does the host need a reboot?" Debian's /var/run/reboot-required flag (written by package
// hooks) is only visible over SSH; the kernel check also works through the PVE API: the
// running kernel (nodes/<n>/status) against the newest installed kernel image package.

export interface RebootStatus {
  /** False when neither SSH nor the API could answer. */
  available: boolean;
  required: boolean;
  source: "ssh" | "api" | null;
  /** /var/run/reboot-required exists. Null when unknown (no SSH). */
  flag: boolean | null;
  /** Packages listed in /var/run/reboot-required.pkgs (SSH only). */
  packages: string[];
  /** `uname -r`, e.g. `7.0.14-28-pve`. */
  runningKernel: string | null;
  /** Newest installed kernel image, in the same form. */
  newestKernel: string | null;
  /** The newest installed kernel is newer than the running one. */
  kernelPending: boolean;
  /** Epoch milliseconds of the check. */
  checkedAt: number;
}

/** Kernel image packages: `proxmox-kernel-7.0.14-30-pve-signed` -> `7.0.14-30-pve`. Meta
 *  packages (`proxmox-kernel-7.0`), headers and the helper are not images and give null. */
export function kernelOfPackage(name: string): string | null {
  const m = /^(?:proxmox|pve)-kernel-(\d+(?:\.\d+)*-\d+(?:-bpo\d+)?-pve)(?:-signed)?$/.exec(name);
  return m ? m[1]! : null;
}

/** Compares kernel releases (`6.8.12-9-pve` < `6.8.12-10-pve`) by their numbers, not as text. */
export function compareKernels(a: string, b: string): number {
  // `-bpo12` says which Debian it was built for, not which kernel is newer.
  const nums = (s: string) => (s.replace(/-bpo\d+/, "").match(/\d+/g) ?? []).map(Number);
  const x = nums(a);
  const y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** The newest kernel among installed package names, or null when none is a kernel image. */
export function newestKernel(installed: readonly string[]): string | null {
  let best: string | null = null;
  for (const name of installed) {
    const k = kernelOfPackage(name);
    if (k && (best === null || compareKernels(k, best) > 0)) best = k;
  }
  return best;
}

export function evaluateReboot(input: {
  source: "ssh" | "api";
  runningKernel: string | null;
  installed: readonly string[];
  flag: boolean | null;
  packages?: readonly string[];
  now?: number;
}): RebootStatus {
  const newest = newestKernel(input.installed);
  const running = input.runningKernel?.trim() || null;
  const kernelPending = newest !== null && running !== null && compareKernels(newest, running) > 0;
  return {
    available: true,
    required: input.flag === true || kernelPending,
    source: input.source,
    flag: input.flag,
    packages: [...new Set(input.packages ?? [])],
    runningKernel: running,
    newestKernel: newest,
    kernelPending,
    checkedAt: input.now ?? Date.now(),
  };
}

export const unavailable = (now = Date.now()): RebootStatus => ({
  available: false,
  required: false,
  source: null,
  flag: null,
  packages: [],
  runningKernel: null,
  newestKernel: null,
  kernelPending: false,
  checkedAt: now,
});

/**
 * What runs on the host: a fixed script, no input from anyone. Every line it prints is tagged,
 * and `@@end` proves it ran to the end (dpkg-query exits non-zero when a pattern matches
 * nothing, so the exit status says little).
 */
export const REBOOT_SCRIPT = [
  'echo "@@kernel $(uname -r)"',
  "if [ -e /var/run/reboot-required ]; then echo '@@flag 1'; else echo '@@flag 0'; fi",
  "sed 's/^/@@pkg /' /var/run/reboot-required.pkgs 2>/dev/null",
  "dpkg-query -W -f '@@deb ${Package} ${db:Status-Abbrev}\\n' 'proxmox-kernel-*' 'pve-kernel-*' 2>/dev/null",
  "echo @@end",
].join("; ");

/** Parses the output of REBOOT_SCRIPT; null when it is incomplete. */
export function parseRebootReport(out: string, now?: number): RebootStatus | null {
  let running: string | null = null;
  let flag: boolean | null = null;
  let ended = false;
  const packages: string[] = [];
  const installed: string[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    const [tag, ...rest] = line.split(/\s+/);
    if (tag === "@@kernel") running = rest[0] ?? null;
    else if (tag === "@@flag") flag = rest[0] === "1";
    else if (tag === "@@pkg" && rest[0]) packages.push(rest[0]);
    // `${db:Status-Abbrev}` is "ii " for an installed package ("rc" = removed, config left).
    else if (tag === "@@deb" && rest[0] && rest[1] === "ii") installed.push(rest[0]);
    else if (tag === "@@end") ended = true;
  }
  if (!ended || flag === null || !running) return null;
  return evaluateReboot({ source: "ssh", runningKernel: running, installed, flag, packages, ...(now !== undefined ? { now } : {}) });
}

function runSsh(target: string, port: number | null, script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Fixed argv, no local shell: the target is validated in config and follows `--`.
    const args = sshArgs(target, port, [script]);
    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"], env: sshEnv(), timeout: 15_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      if (out.length < 200_000) out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 2000) err += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (out.includes("@@end")) resolve(out);
      else reject(new Error(`ssh exited with ${signal ?? code}: ${err.trim().split("\n").pop() ?? ""}`));
    });
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The API-only check: running kernel from nodes/<n>/status, installed ones from apt/versions. */
export async function checkViaApi(pve: Pve, now?: () => number): Promise<RebootStatus> {
  let node = await pve.localNode();
  if (!node) {
    const { data } = await pve.request("GET", "nodes");
    const first = Array.isArray(data) ? data.find(isRecord) : undefined;
    node = typeof first?.node === "string" ? first.node : null;
  }
  if (!node) throw new Error("no node found");
  const base = `nodes/${encodeURIComponent(node)}`;
  const [status, versions] = await Promise.all([pve.request("GET", `${base}/status`), pve.request("GET", `${base}/apt/versions`)]);
  const ck = isRecord(status.data) ? status.data["current-kernel"] : undefined;
  const running = isRecord(ck) && typeof ck.release === "string" ? ck.release : null;
  const installed = (Array.isArray(versions.data) ? versions.data.filter(isRecord) : [])
    .filter((p) => p.CurrentState === "Installed" && typeof p.Package === "string")
    .map((p) => p.Package as string);
  return evaluateReboot({ source: "api", runningKernel: running, installed, flag: null, ...(now ? { now: now() } : {}) });
}

export const REBOOT_CACHE_MS = 60_000;

export interface RebootCheck {
  read(): Promise<RebootStatus>;
  /** The last answer whatever its age, or null (none yet, or dropped by `invalidate`). Reads nothing. */
  peek?(): RebootStatus | null;
  /** Forget the cached answer (after an upgrade). */
  invalidate(): void;
}

export function createRebootCheck(options: {
  target: string | null;
  port?: number | null;
  /** Names the host in the log when there is no SSH target. */
  name?: string;
  pve: Pve;
  /** Injected in tests. */
  ssh?: (target: string, port: number | null, script: string) => Promise<string>;
  now?: () => number;
}): RebootCheck {
  const { target, port = null, pve, ssh = runSsh, now = Date.now } = options;
  let cached: { at: number; value: RebootStatus } | null = null;
  let inflight: Promise<RebootStatus> | null = null;
  let generation = 0;
  // The alert check asks every minute: a lasting problem is logged when it starts or changes,
  // and once more when it is over. SSH and the API are followed apart, so that one changing
  // does not repeat the other.
  const label = `reboot-required (${target || options.name || "host"})`;
  let sshProblem: string | null = null;
  let apiProblem: string | null = null;
  const logSsh = (next: string) => {
    if (next !== sshProblem) console.warn(`${label}: ${next}; asking the API instead`);
    sshProblem = next;
  };

  async function check(): Promise<RebootStatus> {
    if (target) {
      try {
        const parsed = parseRebootReport(await ssh(target, port, REBOOT_SCRIPT), now());
        if (parsed) {
          if (sshProblem !== null || apiProblem !== null) console.log(`${label}: working again`);
          sshProblem = apiProblem = null;
          return parsed;
        }
        logSsh("incomplete answer over SSH");
      } catch (e) {
        logSsh((e as Error).message);
      }
    }
    try {
      const value = await checkViaApi(pve, now);
      if (apiProblem !== null) console.log(`${label}: ${target ? "the API is " : ""}working again`);
      apiProblem = null;
      return value;
    } catch (e) {
      const { message } = e as Error;
      if (message !== apiProblem) console.warn(`${label}: ${message}`);
      apiProblem = message;
      return unavailable(now());
    }
  }

  return {
    read() {
      if (cached && now() - cached.at < REBOOT_CACHE_MS) return Promise.resolve(cached.value);
      if (!inflight) {
        const gen = generation;
        const p: Promise<RebootStatus> = check().then((value) => {
          // A check that started before invalidate() may describe the host before the upgrade.
          if (gen === generation) cached = { at: now(), value };
          if (inflight === p) inflight = null;
          return value;
        });
        inflight = p;
      }
      return inflight;
    },
    peek: () => cached?.value ?? null,
    invalidate() {
      generation++;
      cached = null;
      inflight = null;
    },
  };
}
