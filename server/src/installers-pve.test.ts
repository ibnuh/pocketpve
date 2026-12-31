// pve-install.sh (pve-setup.sh: pve-setup.test.ts): its functions run here with the privileged commands stubbed.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pocketpve-installers-"));
  // The scripts without their last line, so they can be sourced.
  for (const [name, path] of [["pve-install.sh", "scripts/pve-install.sh"]] as const) {
    writeFileSync(join(dir, name), readFileSync(join(root, path), "utf8").replace(/^main "\$@"$/m, ""));
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function bash(script: "pve-install.sh", body: string, env: Record<string, string> = {}) {
  const r = spawnSync("bash", ["-c", `. "$T/${script}"\n${body}`], {
    env: { PATH: process.env.PATH ?? "", T: dir, NO_COLOR: "1", ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("pve-install.sh", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const other = "f".repeat(32);
  const line = (v: string) => `pocketpve-install-id=${v}`;

  // A host with CT 105, its notes and (unless null) the API token's comment.
  function host(body: string, notes: string, comment: string | null) {
    writeFileSync(join(dir, "notes"), notes);
    const tokens = comment === null ? [] : [{ tokenid: "pocketpve-105", comment }];
    writeFileSync(join(dir, "tokens"), JSON.stringify(tokens));
    return bash(
      "pve-install.sh",
      `CTID=105 CTID_GIVEN=1
       can_prompt() { return 1; }
       pvesh() { perl -MJSON::PP -e 'local $/; binmode STDIN, ":utf8"; print encode_json({ description => scalar <STDIN> })' <"$T/notes"; }
       pct() { case "$1" in
         config) echo "hostname: box" ;;
         set) printf '%s' "$4" >"$T/notes.new" ;;
         *) echo "pct $*" >>"$T/calls" ;; esac; }
       pveum() { case "$3 $4" in
         "list pocketpve@pve") cat "$T/tokens" ;;
         "list root@pam") echo '[]' ;;
         modify*) printf '%s' "$7" >"$T/comment.new" ;;
         *) echo "pveum $*" >>"$T/calls" ;; esac; }
       ct_running() { return 1; }
       ${body}`,
    );
  }
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");

  it("upgrades a container whose notes and token carry the same id", () => {
    const r = host("claim_install", `mine\n${line(id)}\n`, line(id));
    expect(r.code, r.err).toBe(0);
    expect(read("notes.new")).toBe("");
  });

  it.each([
    ["another id", line(other), line(id)],
    ["no id in the notes", "hello", line(id)],
    ["no id on the token", line(id), "PocketPVE"],
    ["neither (an earlier version)", "hello", "PocketPVE"],
    ["a short id", line("abc123"), line("abc123")],
    ["an id that is not alone on its line", `see ${line(id)}`, line(id)],
    ["two id lines", `${line(id)}\n${line(other)}`, line(id)],
  ])("refuses %s, with --yes and no terminal", (_, notes, comment) => {
    const r = host("ASSUME_YES=1; claim_install", notes, comment);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--adopt --ctid 105");
    expect(read("notes.new") + read("comment.new")).toBe("");
  });

  it("records a new pair with --adopt and keeps the owner's notes", () => {
    const r = host("ADOPT=1; claim_install", `My notes: 100% é\n\nsecond\n${line(other)}\n`, "PocketPVE");
    expect(r.code, r.err).toBe(0);
    const comment = read("comment.new");
    expect(comment).toMatch(/^pocketpve-install-id=[0-9a-f]{32}$/);
    expect(comment).not.toBe(line(other));
    expect(read("notes.new")).toBe(`My notes: 100% é\n\nsecond\n${comment}`);
  });

  it("needs the API token even with --adopt", () => {
    expect(host("ADOPT=1; claim_install", "x", null).err).toContain("no API token pocketpve-105");
  });

  it("does not destroy a tagged container it cannot show to be its own", () => {
    for (const comment of [null, "PocketPVE", line(other)]) {
      const r = host("UPGRADE=1 ASSUME_YES=1; uninstall", line(id), comment);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Nothing was removed");
      expect(read("calls")).toBe("");
    }
  });

  it("destroys its own container, or an adopted one", () => {
    for (const [adopt, comment] of [[0, line(id)], [1, "PocketPVE"]] as const) {
      rmSync(join(dir, "calls"), { force: true });
      const r = host(`UPGRADE=1 ASSUME_YES=1 ADOPT=${adopt}; uninstall`, line(id), comment);
      expect(r.code, r.err).toBe(0);
      expect(read("calls")).toContain("pct destroy 105 --purge");
      expect(read("calls")).toContain("pveum user token remove pocketpve@pve pocketpve-105");
    }
  });

  it("removes the token the notes name when there are two and neither id matches", () => {
    const both = `pveum() { case "$3 $4" in "list "*) cat "$T/tokens" ;; *) echo "pveum $*" >>"$T/calls" ;; esac; }`;
    for (const user of ["pocketpve@pve", "root@pam"]) {
      rmSync(join(dir, "calls"), { force: true });
      const r = host(`${both}; UPGRADE=1 ASSUME_YES=1 ADOPT=1; uninstall`, `mine\nAPI token: ${user}!pocketpve-105\n${line(id)}`, "PocketPVE");
      expect(r.code, r.err).toBe(0);
      expect(read("calls")).toContain(`pveum user token remove ${user} pocketpve-105`);
    }
  });

  it("leaves a token of a user it never makes one for, whatever the notes say", () => {
    const r = host("UPGRADE=1 ASSUME_YES=1 ADOPT=1; uninstall", "API token: alice@pve!pocketpve-105", null);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("(none recorded for this container)");
    expect(read("calls")).not.toContain("token remove");
  });

  it("names the install's token after an upgrade", () => {
    const r = host("claim_install; UPGRADE=1 SSH_DONE=0 PORT=8600 CT_IP=192.0.2.5 APP_DIR=/opt/pocketpve REPO=x/y; ct() { return 1; }; summary", line(id), line(id));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("API token   pocketpve@pve!pocketpve-105");
    expect(r.out).toContain("pveum user token remove pocketpve@pve pocketpve-105");
  });

  it("says that an upgrade keeps the token when another kind was asked for", () => {
    const note = (mode: string) => bash("pve-install.sh", `parse_args ${mode}; kept_token_note`).err;
    expect(bash("pve-install.sh", "parse_args --strict --ctid 105; kept_token_note").err).toContain("pve-setup.sh --strict --token-name pocketpve-105\n");
    expect(note("--root")).toContain("--root changes nothing here");
    expect(note("--yes")).toBe("");
  });

  it("keeps the given password when the plan is edited and Enter is pressed", () => {
    const r = bash("pve-install.sh", 'ask() { printf -v "$1" %s "${3:-}"; }; ask_secret() { printf -v "$1" %s ""; }; PASSWORD=given-password-1 STORAGE=s; edit_plan; echo "$PASSWORD"');
    expect(r.out, r.err).toBe("given-password-1\n");
  });

  // pve-install.sh with the host's and container's /root moved into the test folder.
  function movedRoot() {
    mkdirSync(join(dir, "root/.ssh"), { recursive: true });
    const script = readFileSync(join(dir, "pve-install.sh"), "utf8").replaceAll("/root/", `${dir}/root/`);
    writeFileSync(join(dir, "pve-install.sh"), script);
    return join(dir, "root/.ssh/authorized_keys");
  }

  it("leaves authorized_keys alone when it cannot filter it", () => {
    const keys = movedRoot();
    writeFileSync(keys, "ssh-ed25519 AAAA admin\nssh-ed25519 BBBB pocketpve-105 (PocketPVE in CT 105)\n");
    const before = readFileSync(keys, "utf8");
    const r = host('grep() { case "$1" in -v) return 2 ;; *) command grep "$@" ;; esac; }; WORK="$T" UPGRADE=1 ASSUME_YES=1; uninstall', line(id), line(id));
    expect(r.code).not.toBe(0);
    expect(readFileSync(keys, "utf8")).toBe(before);
  });

  it("adds SSH_TARGET on a line of its own", () => {
    movedRoot();
    mkdirSync(join(dir, "app/data/.ssh"), { recursive: true });
    writeFileSync(join(dir, "app/.env"), "PORT=8600");
    writeFileSync(join(dir, "app/data/.ssh/id_ed25519.pub"), "ssh-ed25519 AAAA pocketpve\n");
    const r = bash(
      "pve-install.sh",
      `CTID=105 WORK="$T" APP_DIR="$T/app" PVE_IP=192.0.2.10
       ct() { case "$1" in systemctl|runuser) ;; *) "$@" ;; esac; }
       pct() { [ "$1" != push ] || cp "$3" "$4"; }
       runuser() { shift 3; "$@"; }; export -f runuser
       setup_ssh`,
    );
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, "app/.env"), "utf8")).toBe("PORT=8600\nSSH_TARGET=root@192.0.2.10\n");
  });

  it("takes --adopt only with --ctid", () => {
    expect(bash("pve-install.sh", "parse_args --adopt").err).toContain("--adopt needs --ctid");
    expect(bash("pve-install.sh", "parse_args --adopt --ctid 105").code).toBe(0);
    expect(execFileSync("bash", [join(root, "scripts/pve-install.sh"), "--help"], { encoding: "utf8" })).toContain("--adopt");
  });

  it("prints what the container says without control characters", () => {
    const r = bash(
      "pve-install.sh",
      `CTID=105 UPGRADE=1 WORK="$T" LOG="$T/log" INSTALL_SH=x
       pct() { case "$1" in exec)
         printf '==> \\033]52;c;eA==\\007step\\r\\n    ok  fine\\302\\233 2J\\n'
         printf 'raw\\033[2J\\ttail'
         return 1 ;; esac; }
       run_install`,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("    ]52;c;eA==step\n      ok  fine 2J\n");
    expect(r.err).toContain("raw[2J\ttail\n");
    expect(r.out + r.err).not.toMatch(/[^\t\n -~]/);
  });

  it("cleans the error output of commands in the container and keeps their status", () => {
    const r = bash("pve-install.sh", `pct() { echo value; printf 'bad\\033[2J\\n' >&2; return 3; }
      rc=0; v="$(CTID=105 ct x)" || rc=$?; echo "$v $rc"`);
    expect(r.out).toBe("value 3\n");
    expect(r.err).toBe("bad[2J\n");
  });

  it("keeps what a container prints for its file checks off the terminal", () => {
    const loud = `pct() { case "$1 $4" in "exec test"|"exec grep") printf '\\033[2Jout\\n'; printf '\\033[2Jerr\\n' >&2 ;; esac; }`;
    const upgrade = bash(
      "pve-install.sh",
      `${loud}
       APP_DIR=/opt/pocketpve
       preflight() { :; }; choose_target() { CTID=105; UPGRADE=1; }; claim_install() { :; }; get_sources() { :; }
       wait_for_network() { :; }; run_install() { :; }; wait_app() { :; }; summary() { :; }
       main`,
    );
    expect(upgrade.code, upgrade.err).toBe(0);
    expect(upgrade.out + upgrade.err).not.toContain("[2J");
    const end = bash("pve-install.sh", `${loud}; CTID=105 CT_IP=192.0.2.5 TOKEN_ID='pocketpve@pve!pocketpve-105'; summary`);
    expect(end.code, end.err).toBe(0);
    expect(end.out).toContain("on (unchanged)");
    expect(end.out + end.err).not.toContain("[2J");
  });

  it("offers --vm-monitor with the least token only", () => {
    expect(bash("pve-install.sh", "parse_args --vm-monitor; echo $VM_MONITOR").out).toBe("1\n");
    for (const mode of ["--strict", "--root"]) {
      expect(bash("pve-install.sh", `parse_args --vm-monitor ${mode}`).err).toContain("--vm-monitor cannot be used");
    }
  });

  it("drops a gateway given without --ip before the plan shows it", () => {
    const r = bash(
      "pve-install.sh",
      `CTID=105 BRIDGE=lo STORAGE=s TEMPLATE_STORAGE=s PVE_URL=https://192.0.2.10:8006
       pvesm() { printf 'Name\\ns\\n'; }
       parse_args --gateway 192.0.2.1; validate_settings; show_plan`,
    );
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("--gateway is only used with --ip");
    expect(r.out).not.toContain("192.0.2.1 ");
    expect(r.out).not.toContain("via");
  });

  it("uses sibling scripts only when it runs from its own file", () => {
    const source = `${readFileSync(join(dir, "pve-install.sh"), "utf8")}\nfind_script_dir; echo "[$SCRIPT_DIR]"\n`;
    // With -c and with a pipe, bash names its functions' source "bash": a file of that name.
    writeFileSync(join(dir, "bash"), source);
    const run = (args: string[], input = "") => execFileSync("bash", args, { cwd: dir, input, encoding: "utf8" });
    expect(run(["-c", source])).toBe("[]\n");
    expect(run([], source)).toBe("[]\n");
    writeFileSync(join(dir, "copy.sh"), source);
    expect(run(["copy.sh"])).toBe(`[${realpathSync(dir)}]\n`);
  });
});
