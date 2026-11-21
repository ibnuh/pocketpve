import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * OpenSSH connection sharing for the short, non-interactive ssh runs (sensors, the
 * reboot-required check, the Wake-on-LAN relay): the first run to a target starts a master
 * that stays up for MUX_PERSIST after the last use, and later runs reuse its connection
 * instead of a new key exchange. That matters for hosts behind a slow link. The node shell
 * and the upgrade terminal do not use it (shell.ts): they are long, interactive sessions.
 *
 * The control sockets live in a directory only this user can enter (mode 700, owned by us,
 * not a symlink). When that cannot be had, or its path is too long for a Unix socket, ssh
 * runs as before, without sharing.
 */
export const MUX_PERSIST = "60s";
/**
 * A Unix socket path holds at most 104-108 bytes, and ssh binds the master to
 * `<ControlPath>.<16 random characters>` first; `%C` is 40 hex characters.
 */
export const MAX_MUX_DIR = 45;

/** The control socket directory, created when missing; null when it is not safe or too long. */
export function prepareMuxDir(base: string, uid: number | null = process.getuid?.() ?? null): string | null {
  if (uid === null || !isAbsolute(base)) return null;
  const dir = join(base, `pocketpve-ssh-${uid}`);
  if (dir.length > MAX_MUX_DIR) return null;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
  }
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) return null;
  } catch {
    return null;
  }
  return dir;
}

let muxDir: string | null | undefined;

/** Where this process keeps its control sockets (looked up once). */
export function sshMuxDir(): string | null {
  if (muxDir === undefined) {
    const runtime = process.env.XDG_RUNTIME_DIR;
    muxDir = (runtime && prepareMuxDir(runtime)) || prepareMuxDir(tmpdir());
    if (!muxDir) console.warn("ssh: no private directory for control sockets; every ssh run makes its own connection");
  }
  return muxDir;
}

/**
 * The argv after `ssh` for a FIXED remote command (never built from user input): batch mode
 * (no prompts), a connect timeout, connection sharing when `muxDir` is set, then `--`, the
 * validated target and the command.
 */
export function sshArgs(target: string, port: number | null, command: readonly string[], muxDir: string | null = sshMuxDir()): string[] {
  const mux = muxDir
    ? [
        "-o", "ControlMaster=auto",
        "-o", `ControlPath=${join(muxDir, "%C")}`,
        "-o", `ControlPersist=${MUX_PERSIST}`,
        // A master on a link that died goes away instead of hanging every later run.
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=2",
      ]
    : [];
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ...mux, ...(port ? ["-p", String(port)] : []), "--", target, ...command];
}
