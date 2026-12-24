import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_MUX_DIR, MUX_MAX_AGE_MS, prepareMuxDir, sshArgs } from "./ssh.ts";

// Short on purpose: the control socket path has to fit a Unix socket address.
const base = mkdtempSync(join("/tmp", "pp-"));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
const uid = process.getuid!();

describe("prepareMuxDir", () => {
  it("creates a private directory for the control sockets", () => {
    const dir = prepareMuxDir(base, uid);
    expect(dir).toBe(join(base, `pocketpve-ssh-${uid}`));
    expect(statSync(dir!).mode & 0o777).toBe(0o700);
    expect(prepareMuxDir(base, uid)).toBe(dir); // an existing one is fine
  });

  it("refuses a directory others can enter, a symlink, a foreign owner or a long path", () => {
    const loose = mkdtempSync(join(base, "l"));
    mkdirSync(join(loose, `pocketpve-ssh-${uid}`), { mode: 0o755 });
    chmodSync(join(loose, `pocketpve-ssh-${uid}`), 0o755);
    expect(prepareMuxDir(loose, uid)).toBeNull();

    const linked = mkdtempSync(join(base, "s"));
    const real = mkdtempSync(join(base, "r"));
    chmodSync(real, 0o700);
    symlinkSync(real, join(linked, `pocketpve-ssh-${uid}`));
    expect(prepareMuxDir(linked, uid)).toBeNull();

    const other = mkdtempSync(join(base, "o"));
    mkdirSync(join(other, `pocketpve-ssh-${uid + 1}`), { mode: 0o700 });
    expect(prepareMuxDir(other, uid + 1)).toBeNull();

    expect(prepareMuxDir(join(base, "x".repeat(MAX_MUX_DIR)), uid)).toBeNull();
    expect(prepareMuxDir("relative/dir", uid)).toBeNull();
    expect(prepareMuxDir(base, null)).toBeNull(); // no uid (Windows)
  });

  it("refuses a path that is a file", () => {
    const dir = mkdtempSync(join(base, "f"));
    writeFileSync(join(dir, `pocketpve-ssh-${uid}`), "");
    expect(prepareMuxDir(dir, uid)).toBeNull();
  });
});

describe("sshArgs", () => {
  it("keeps batch mode and the fixed command after --, and shares the connection when it can", () => {
    expect(sshArgs("root@pve", 2222, ["sensors", "-j"], "/run/user/1000/pocketpve-ssh-1000", 11 * MUX_MAX_AGE_MS)).toEqual([
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=5",
      "-o", "ControlMaster=auto",
      "-o", "ControlPath=/run/user/1000/pocketpve-ssh-1000/%Cb",
      "-o", "ControlPersist=60s",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=2",
      "-p", "2222",
      "--", "root@pve", "sensors", "-j",
    ]);
  });

  it("opens a new connection every ten minutes, however busy the old one is", () => {
    const at = (ms: number) => sshArgs("root@pve", null, ["uname"], "/run/x", ms).find((a) => a.startsWith("ControlPath="));
    expect(at(MUX_MAX_AGE_MS - 1)).toBe(at(0));
    expect(at(MUX_MAX_AGE_MS)).not.toBe(at(0));
    expect(at(37 * MUX_MAX_AGE_MS)).toMatch(/^ControlPath=\/run\/x\/%C[0-9a-z]$/);
  });

  it("runs without sharing when there is no private directory", () => {
    expect(sshArgs("root@pve", null, ["uname"], null)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", "root@pve", "uname"]);
  });
});
