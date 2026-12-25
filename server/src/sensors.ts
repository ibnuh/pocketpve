import { spawn } from "node:child_process";
import { sshArgs } from "./ssh.ts";

export interface Reading {
  chip: string;
  label: string;
  temp: number;
  high?: number;
  crit?: number;
}

export interface SensorsResult {
  available: boolean;
  readings: Reading[];
  /** Why there are no readings: no SSH_TARGET, `sensors` missing on the host (lm-sensors not
   *  installed), the host unreachable over SSH, or `sensors` failed. Absent when available. */
  reason?: "no-ssh" | "not-installed" | "unreachable" | "error";
}

/** ssh's own exit status (255 = could not connect) or the remote command's (127 = not found). */
export class SshError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

export function failureReason(e: unknown): NonNullable<SensorsResult["reason"]> {
  if (e instanceof SshError && e.code === 127) return "not-installed";
  if (e instanceof SshError && e.code === 255) return "unreachable";
  return "error";
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Flattens `sensors -j` output (chip -> feature -> subfeature) into temperature readings. */
export function parseSensors(json: unknown): Reading[] {
  const readings: Reading[] = [];
  if (!isObject(json)) return readings;
  for (const [chip, features] of Object.entries(json)) {
    if (!isObject(features)) continue;
    for (const [label, subs] of Object.entries(features)) {
      if (!isObject(subs)) continue; // e.g. "Adapter": "ISA adapter"
      for (const [key, value] of Object.entries(subs)) {
        const m = /^(temp\d+)_input$/.exec(key);
        if (!m || typeof value !== "number" || !Number.isFinite(value)) continue;
        const reading: Reading = { chip, label, temp: value };
        const high = subs[`${m[1]}_max`];
        const crit = subs[`${m[1]}_crit`];
        if (typeof high === "number" && Number.isFinite(high)) reading.high = high;
        if (typeof crit === "number" && Number.isFinite(crit)) reading.crit = crit;
        readings.push(reading);
      }
    }
  }
  return readings;
}

/** ssh gets what it needs from the environment, and none of the server's secrets. */
export function sshEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "SSH_AUTH_SOCK", "XDG_RUNTIME_DIR"])
    if (source[name] !== undefined) env[name] = source[name];
  return env;
}

/** Runs a FIXED remote command over ssh (never built from user input). */
export function runSsh(target: string, port: number | null, command: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Fixed argv, no local shell: the target is validated in config and follows `--`.
    const args = sshArgs(target, port, command);
    const child = spawn("ssh", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: sshEnv(),
      timeout,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      if (out.length < 1_000_000) out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 2000) err += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve(out);
      else reject(new SshError(`ssh exited with ${signal ?? code}: ${err.trim().split("\n").pop() ?? ""}`, code));
    });
  });
}

const runSensors = (target: string, port: number | null) => runSsh(target, port, ["sensors", "-j"], 10_000);

/** Installs lm-sensors on the host (Debian/Proxmox), non-interactively. */
export const runInstallSensors = (target: string, port: number | null) =>
  runSsh(
    target,
    port,
    ["DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", "lm-sensors"],
    300_000,
  );

const CACHE_MS = 10_000;

export interface SensorsReader {
  (): Promise<SensorsResult>;
  /** Drops the cached result (after installing lm-sensors). */
  invalidate(): void;
}

export function createSensors(
  target: string | null,
  run: (target: string, port: number | null) => Promise<string> = runSensors,
  port: number | null = null,
): SensorsReader {
  let cached: { at: number; value: SensorsResult } | null = null;
  let inflight: Promise<SensorsResult> | null = null;
  let generation = 0;
  // The alert check reads the sensors every minute: a lasting problem is logged when it starts
  // or changes, and once more when it is over.
  let problem: string | null = null;
  const logChange = (next: string | null) => {
    if (next === problem) return;
    if (next) console.warn(`sensors (${target}): ${next}`);
    else console.log(`sensors (${target}): working again`);
    problem = next;
  };

  const read = function read(): Promise<SensorsResult> {
    if (!target) return Promise.resolve({ available: false, readings: [], reason: "no-ssh" });
    if (cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.value);
    if (inflight) return inflight;
    const gen = generation;
    const p: Promise<SensorsResult> = run(target, port)
      .then((out): SensorsResult => {
        const readings = parseSensors(JSON.parse(out));
        logChange(null);
        return { available: true, readings };
      })
      .catch((e: Error): SensorsResult => {
        logChange(e.message);
        return { available: false, readings: [], reason: failureReason(e) };
      })
      .then((value) => {
        // Failures are cached as well, so a broken SSH setup is not retried on every poll.
        // A read that started before invalidate() may describe the host before the install.
        if (gen === generation) cached = { at: Date.now(), value };
        if (inflight === p) inflight = null;
        return value;
      });
    inflight = p;
    return p;
  };
  return Object.assign(read, {
    invalidate: () => {
      generation++;
      cached = null;
      inflight = null;
    },
  });
}

/** One install at a time per host; a second request joins the running one. */
export function createSensorsInstaller(
  target: string | null,
  port: number | null,
  sensors: SensorsReader,
  run: (target: string, port: number | null) => Promise<string> = runInstallSensors,
) {
  let running: Promise<void> | null = null;
  return function install(): Promise<void> {
    if (!target) return Promise.reject(new Error("SSH_TARGET is not set for this host"));
    running ??= run(target, port)
      .then(() => undefined)
      .finally(() => {
        running = null;
        sensors.invalidate();
      });
    return running;
  };
}

