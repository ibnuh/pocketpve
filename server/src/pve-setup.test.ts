// scripts/pve-setup.sh, run with a stand-in for pveum. Apart from the other installers' tests, so that they run side by side.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
let dir = "";

beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "pocketpve-setup-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pve-setup.sh", () => {
  const PVE8 = "Sys.Audit,Sys.Modify,VM.Audit,VM.Monitor";
  const DEFAULT = "Sys.Audit,Sys.Modify,VM.Audit";

  // A host whose release knows PVE8's privileges and whose PocketPVE role has `role` (null: none).
  function setup(args: string[], role: string | null, known = PVE8) {
    // Without the checks that need root on a real host.
    const script = readFileSync(join(root, "scripts/pve-setup.sh"), "utf8").replace(/^(\[ "\$\(id -u\)"|command -v pveum|\[ -d \/etc\/pve).*$/gm, "");
    writeFileSync(join(dir, "pve-setup.sh"), script);
    const roles = [{ roleid: "Administrator", privs: known }, ...(role === null ? [] : [{ roleid: "PocketPVE", privs: role }])];
    writeFileSync(join(dir, "roles"), JSON.stringify(roles));
    writeFileSync(
      join(dir, "pveum"),
      `#!/bin/sh
case "$1 $2 $3" in
  "role list "*) cat "$T/roles" ;;
  "role add "*|"role modify "*) echo "$5" >"$T/privs" ;;
  "user list "*) echo '[]' ;;
  "user token add") echo '{"value":"s"}' ;;
esac
`,
    );
    chmodSync(join(dir, "pveum"), 0o755);
    const r = spawnSync("bash", [join(dir, "pve-setup.sh"), ...args], { env: { PATH: `${dir}:${process.env.PATH}`, T: dir }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return { privs: readFileSync(join(dir, "privs"), "utf8").trim(), err: r.stderr };
  }

  it("keeps a strict role strict unless told otherwise", () => {
    const again = setup(["--rotate", "--token-name", "pocketpve-105"], "Sys.Audit,VM.Audit");
    expect(again.privs).toBe("Sys.Audit,VM.Audit");
    expect(again.err).toContain("==> Role PocketPVE has no Sys.Modify: keeping it strict (to add it: bash pve-setup.sh --no-strict --token-name pocketpve-105)");
    expect(setup(["--no-strict"], "Sys.Audit,VM.Audit").privs).toBe(DEFAULT);
    expect(setup([], null).privs).toBe(DEFAULT);
  });

  it("gives VM.Monitor only with --vm-monitor, and says when it takes it away", () => {
    expect(setup(["--vm-monitor"], null).privs).toBe(PVE8);
    const again = setup([], PVE8);
    expect(again.privs).toBe(DEFAULT);
    expect(again.err).toContain("==> Removing VM.Monitor from role PocketPVE");
    expect(again.err).toContain("--vm-monitor");
    expect(setup([], null).err).not.toContain("Removing VM.Monitor");
    const pve9 = setup(["--vm-monitor"], null, DEFAULT);
    expect(pve9.privs).toBe(DEFAULT);
    expect(pve9.err).toContain("--vm-monitor does nothing here");
    for (const other of ["--strict", "--root"]) {
      const r = spawnSync("bash", [join(root, "scripts/pve-setup.sh"), "--vm-monitor", other], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--vm-monitor");
    }
  });

  it("leaves VM.Monitor out with --strict", () => {
    expect(setup(["--strict"], null).privs).toBe("Sys.Audit,VM.Audit");
  });

  it("keeps privileges added to the role, but not the ones it takes away", () => {
    const known = `${PVE8},VM.Config.CPU,VM.Config.Memory`;
    const added = `${PVE8},VM.Config.CPU,VM.Config.Memory`;
    const again = setup(["--rotate"], added, known);
    expect(again.privs).toBe(`${DEFAULT},VM.Config.CPU,VM.Config.Memory`);
    expect(again.err).toContain("==> Keeping privileges added to role PocketPVE: VM.Config.CPU VM.Config.Memory");
    expect(setup(["--vm-monitor"], added, known).privs).toBe(`${DEFAULT},VM.Monitor,VM.Config.CPU,VM.Config.Memory`);
    expect(setup(["--strict"], added, known).privs).toBe("Sys.Audit,VM.Audit,VM.Config.CPU,VM.Config.Memory");
    expect(setup([], DEFAULT).err).not.toContain("Keeping privileges");
  });
});

describe("pve-setup.sh --remove", () => {
  const made = { userid: "pocketpve@pve", comment: "PocketPVE API user (no password, token only)" };
  const acl = (ugid: string) => ({ path: "/", ugid, roleid: "PocketPVE" });

  // A host with these users, tokens of the user and ACL entries; returns what was deleted.
  function remove(users: object[], tokens: string[], entries: object[] | "unreadable", args: string[] = []) {
    const script = readFileSync(join(root, "scripts/pve-setup.sh"), "utf8").replace(/^(\[ "\$\(id -u\)"|command -v pveum|\[ -d \/etc\/pve).*$/gm, "");
    writeFileSync(join(dir, "pve-setup.sh"), script);
    writeFileSync(join(dir, "users"), JSON.stringify(users));
    writeFileSync(join(dir, "tokens"), JSON.stringify(tokens.map((tokenid) => ({ tokenid }))));
    writeFileSync(join(dir, "acl"), entries === "unreadable" ? "" : JSON.stringify(entries));
    writeFileSync(join(dir, "calls"), "");
    writeFileSync(
      join(dir, "pveum"),
      `#!/bin/sh
case "$1 $2 $3" in
  "role list "*) echo '[{"roleid":"PocketPVE","privs":"Sys.Audit"}]' ;;
  "user list "*) cat "$T/users" ;;
  "user token list") cat "$T/tokens" ;;
  "acl list "*) cat "$T/acl" ;;
  *) echo "$*" >>"$T/calls" ;;
esac
`,
    );
    chmodSync(join(dir, "pveum"), 0o755);
    const r = spawnSync("bash", [join(dir, "pve-setup.sh"), "--remove", ...args], { env: { PATH: `${dir}:${process.env.PATH}`, T: dir }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map((c) => c.split(" ").slice(0, 3).join(" "));
  }

  it("removes the token, user and role it made", () => {
    expect(remove([made], ["pocketpve"], [acl("pocketpve@pve")])).toEqual(["user token remove", "acl delete /", "user delete pocketpve@pve", "role delete PocketPVE"]);
  });

  it("keeps the user and role while other installs have tokens", () => {
    expect(remove([made], ["pocketpve", "pocketpve-105"], [acl("pocketpve@pve")])).toEqual(["user token remove"]);
  });

  it("never deletes a user it did not make", () => {
    const calls = remove([{ userid: "alice@pve" }], ["pocketpve"], [acl("alice@pve")], ["--user", "alice@pve"]);
    expect(calls).toEqual(["user token remove", "acl delete /", "role delete PocketPVE"]);
  });

  it("keeps a role that another user still has", () => {
    expect(remove([made], ["pocketpve"], [acl("pocketpve@pve"), acl("bob@pve")])).toEqual(["user token remove", "acl delete /", "user delete pocketpve@pve"]);
  });

  it("keeps the role when it cannot read who has it", () => {
    expect(remove([made], ["pocketpve"], "unreadable")).toEqual(["user token remove", "acl delete /", "user delete pocketpve@pve"]);
  });
});
