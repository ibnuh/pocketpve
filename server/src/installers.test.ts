// install.sh (the scripts for a Proxmox host: installers-pve.test.ts): its functions run here with the privileged commands stubbed.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pocketpve-installers-"));
  // The scripts without their last line, so they can be sourced.
  for (const [name, path] of [["install.sh", "install.sh"]] as const) {
    writeFileSync(join(dir, name), readFileSync(join(root, path), "utf8").replace(/^main "\$@"$/m, ""));
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function bash(script: "install.sh", body: string, env: Record<string, string> = {}) {
  const r = spawnSync("bash", ["-c", `. "$T/${script}"\n${body}`], {
    env: { PATH: process.env.PATH ?? "", T: dir, NO_COLOR: "1", ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("install.sh", () => {
  it("gives the service user's commands no secrets, and keeps proxy settings off command lines", () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "runuser"), '#!/bin/sh\necho "args: $*"\nshift 3\nexec "$@"\n');
    chmodSync(join(bin, "runuser"), 0o755);
    const r = bash("install.sh", 'PATH="$T/bin:$PATH"; as_svc env', {
      GITHUB_TOKEN: "gh-secret",
      PVE_TOKEN_SECRET: "pve-secret",
      APP_PASSWORD: "app-secret",
      SESSION_SECRET: "session-secret",
      HTTPS_PROXY: "http://user:p'w d@proxy.example.com:3128",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/my ca.pem",
    });
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(/-secret/);
    expect(r.out).toContain("HTTPS_PROXY=http://user:p'w d@proxy.example.com:3128\n");
    expect(r.out).toContain("NODE_EXTRA_CA_CERTS=/etc/ssl/my ca.pem\n");
    expect(r.out.split("\n")[0]).toBe("args: -u pocketpve -- env");
  });

  it("does not load or write through what the build left in the tree", () => {
    writeFileSync(join(dir, "victim"), "untouched\n");
    writeFileSync(join(dir, "evil.cjs"), 'require("fs").writeFileSync(process.env.T + "/ran", "x")');
    mkdirSync(join(dir, "app"));
    const r = bash(
      "install.sh",
      `DIR="$T/app" NODE_BIN="$NODE" SYSTEMD=0 LOG="$T/log"
       fetch_source() { mkdir -p "$1/dist"; echo '{"version":"9.9.9"}' >"$1/package.json"; : >"$1/dist/index.html"; }
       chown() { :; }
       stop_svc_processes() { echo stopped; }
       as_svc() { case "$*" in *"prune --prod"*)
         ln -s "$T/victim" "$DIR/app.new/.pocketpve-ref"
         ln -sf "$T/evil.cjs" "$DIR/app.new/package.json" ;; esac; }
       build_app`,
      { NODE: process.execPath },
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("stopped");
    expect(r.out).toContain("Built PocketPVE 9.9.9");
    expect(existsSync(join(dir, "ran"))).toBe(false);
    expect(readFileSync(join(dir, "victim"), "utf8")).toBe("untouched\n");
    const ref = join(dir, "app/app.new/.pocketpve-ref");
    expect(lstatSync(ref).isFile()).toBe(true);
    expect(readFileSync(ref, "utf8")).toMatch(/^ref=main\n/);
  });

  it("knows whether the service itself listens where the probe arrives", async () => {
    const open = async (host: string) => {
      const server = createServer();
      await new Promise<void>((done) => server.listen(0, host, done));
      return server;
    };
    const [own, any, other, any6] = await Promise.all(["127.0.0.1", "0.0.0.0", "127.0.0.2", "::"].map(open));
    const me = String(process.pid);
    const probes: [server: Server, probe: string, pid: string, listens: string][] = [
      [own!, "127.0.0.1", me, "yes"],
      [any!, "127.0.0.1", me, "yes"],
      [any6!, "[::1]", me, "yes"],
      [other!, "127.0.0.2", me, "yes"],
      [other!, "127.0.0.1", me, "no"], // only on another address
      [own!, "[::1]", me, "no"],
      [own!, "127.0.0.1", "$$", "no"], // another process
      [own!, "127.0.0.1", "0", "no"], // not running
    ];
    // One bash for all of them: starting it is what takes the time.
    const run = probes.map(([server, probe, pid]) => `systemctl() { echo ${pid}; }; service_listens 'http://${probe}:${(server.address() as AddressInfo).port}' && echo yes || echo no`);
    expect(bash("install.sh", `SERVICE=x\n${run.join("\n")}`).out.trim().split("\n")).toEqual(probes.map(([, , , listens]) => listens));
    for (const server of [own, any, other, any6]) await new Promise((done) => server!.close(done));
  });

  it("runs no Python module left in the folder it is started from", () => {
    for (const name of ["socket", "struct"]) writeFileSync(join(dir, `${name}.py`), `open("ran-${name}", "w")\n`);
    // service_listens finds no listener here; only the imports matter.
    const r = bash("install.sh", 'cd "$T"; SERVICE=x; systemctl() { echo $$; }; first_address localhost; service_listens http://127.0.0.1:1 || true');
    expect(r.out, r.err).toMatch(/^(127\.0\.0\.1|::1)$/m);
    for (const name of ["socket", "struct"]) expect(existsSync(join(dir, `ran-${name}`))).toBe(false);
  });

  it("sends the password only to a container that runs, never restarted and publishes the port", () => {
    const publishes = (inspects: string[]) =>
      bash("install.sh", inspects.map((inspect) => `docker() { ${inspect}; }; container_publishes 8600 && echo yes || echo no`).join("\n")).out.trim().split("\n");
    expect(publishes(["echo 'true 0 8600'", "echo 'true 0 8600 8600'"])).toEqual(["yes", "yes"]); // also on IPv4 and IPv6
    expect(publishes(["echo 'false 0 8600'", "echo 'true 1 8600'", "echo 'true 0'", "echo 'true 0 18600'"])).toEqual(["no", "no", "no", "no"]);
    expect(publishes(["return 1"])).toEqual(["no"]); // no such container
  });

  it("probes the address the service is told to listen on", () => {
    const urls = (...listen: string[]) => bash("install.sh", listen.map((at) => `health_url "$(first_address '${at}')" 8600; echo`).join("\n")).out.trim().split("\n");
    expect(urls("0.0.0.0", "127.0.0.1", "127.0.0.2")).toEqual(["http://127.0.0.1:8600", "http://127.0.0.1:8600", "http://127.0.0.2:8600"]);
    expect(urls("::", "::1", "192.0.2.7")).toEqual(["http://[::1]:8600", "http://[::1]:8600", "http://192.0.2.7:8600"]);
    expect(urls("localhost")[0]).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]):8600$/);
  });

  it("starts the old version again when an upgrade fails after stopping it", () => {
    const run = (stopped: number) => bash("install.sh", `systemctl() { echo "systemctl $*" >&3; }; SVC_STOPPED=${stopped}; cleanup 3>&1`).out;
    expect(run(1)).toBe("systemctl start pocketpve\n");
    expect(run(0)).toBe("");
  });

  it("ends the service user's processes and no others", () => {
    const proc = (pid: number | "self", uid: number, state = "S", ns = "host", cgroup = "0::/system.slice/pocketpve.service") => {
      const at = join(dir, "proc", String(pid));
      mkdirSync(join(at, "ns"), { recursive: true });
      writeFileSync(join(at, "status"), `State:\t${state}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      writeFileSync(join(at, "cgroup"), `${cgroup}\n`);
      symlinkSync(`pid:[${ns}]`, join(at, "ns/pid"));
    };
    const run = "0::/user.slice/session-1.scope";
    proc("self", 0, "S", "host", run);
    proc(11, 990);
    proc(12, 0);
    proc(13, 9900);
    proc(14, 990, "Z");
    proc(15, 990, "S", "docker", "0::/system.slice/docker-1.scope"); // a container that uses the same number
    proc(16, 990, "S", "own", run); // left by the build, in a namespace of its own
    const r = bash("install.sh", 'id() { echo 990; }; sleep() { :; }; kill() { echo "kill $2"; rm -r "$T/proc/$2"; }; stop_svc_processes "$T/proc"');
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe("kill 11\nkill 16\n");
  });

  it("keeps settings from the environment, whatever the spacing, and never drops one silently", () => {
    const env = { PROTECTED_VMIDS: " 100, 101 102 ", READ_ONLY: " 1 ", APP_ALLOWED_HOSTS: "a.example.com, b.example.com:8443" };
    const ok = bash("install.sh", "check_optional_env; optional_env_lines", env);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toBe("PROTECTED_VMIDS=100,101,102\nREAD_ONLY=1\nAPP_ALLOWED_HOSTS=a.example.com,b.example.com:8443\n");
    const bad = bash("install.sh", "check_optional_env; optional_env_lines", { PROTECTED_VMIDS: '"100",101' });
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("PROTECTED_VMIDS");
    expect(bash("install.sh", "check_optional_env; optional_env_lines").out).toBe("");
  });

  it("says in the compose file it writes how to trust a proxy on the same machine", () => {
    const r = bash("install.sh", 'DIR="$T"; write_compose example/image');
    expect(r.code, r.err).toBe(0);
    const compose = readFileSync(join(dir, "docker-compose.yml"), "utf8");
    expect(compose).toContain("# client: set TRUSTED_PROXIES in .env");
    expect(compose).toContain("-f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}'");
  });

  it("warns that --password is visible, and only then", () => {
    expect(bash("install.sh", "parse_args --password=abcdefghijkl").err).toContain("Prefer APP_PASSWORD=");
    expect(bash("install.sh", "parse_args", { APP_PASSWORD: "abcdefghijkl" }).err).toBe("");
  });

  it("prints SSH setup commands that do not write into the data directory as root", () => {
    const stubs = 'DIR="$T" PVE_HOST=pve.example.com FRESH=0 SYSTEMD=1; as_svc() { :; }';
    const native = bash("install.sh", `${stubs}; summary_native 0.0.0.0 8600 1`);
    expect(native.out).toContain("| runuser -u pocketpve -- tee -a ");
    const docker = bash("install.sh", `${stubs}; summary_docker 0.0.0.0 8600 1`);
    expect(docker.out).toContain("docker compose exec -T pocketpve ssh-keygen ");
    for (const out of [native.out, docker.out]) expect(out).not.toMatch(/>>? *\S*data\S*known_hosts(?!')/);
  });

  // uninstall() with the unit file in the test folder and the privileged commands stubbed.
  function uninstall(target: string, extra = "") {
    const script = readFileSync(join(dir, "install.sh"), "utf8").replaceAll("/etc/systemd/system/", `${dir}/units/`);
    writeFileSync(join(dir, "install.sh"), script);
    return bash("install.sh", `DIR="$T/${target}" ASSUME_YES=1; id() { echo 0; }; systemctl() { :; }; userdel() { echo userdel >>"$T/calls"; }; ${extra}\nuninstall`);
  }

  it("removes nothing when the service runs from another folder than --dir", () => {
    mkdirSync(join(dir, "units"));
    mkdirSync(join(dir, "custom"));
    writeFileSync(join(dir, "custom/.pocketpve-install"), "mode=native\n");
    writeFileSync(join(dir, "units/pocketpve.service"), `[Service]\nWorkingDirectory=${dir}/custom/app\n`);
    for (const marker of [false, true]) {
      if (marker) {
        mkdirSync(join(dir, "default"));
        writeFileSync(join(dir, "default/.pocketpve-install"), "mode=native\n");
      }
      const r = uninstall("default");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`--uninstall --dir ${dir}/custom`);
      expect(existsSync(join(dir, "units/pocketpve.service"))).toBe(true);
      expect(existsSync(join(dir, "calls"))).toBe(false);
    }
    expect(existsSync(join(dir, "default"))).toBe(true);
    const own = uninstall("custom");
    expect(own.code, own.err).toBe(0);
    expect(existsSync(join(dir, "custom"))).toBe(false);
    expect(existsSync(join(dir, "units/pocketpve.service"))).toBe(false);
  });

  it("uninstalls an install that has no service (no systemd there)", () => {
    mkdirSync(join(dir, "plain"));
    writeFileSync(join(dir, "plain/.pocketpve-install"), "mode=native\n");
    const r = uninstall("plain");
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(dir, "plain"))).toBe(false);
  });

  it("names a custom --dir in the upgrade and remove hints", () => {
    const hints = (summary: string, at: string) => bash("install.sh", `DIR=${at} PVE_HOST=pve.example.com FRESH=0 SYSTEMD=1; as_svc() { :; }; ${summary} 0.0.0.0 8600 1`).out;
    for (const summary of ["summary_native", "summary_docker"]) {
      const custom = hints(summary, "/srv/pp");
      expect(custom).toContain("run this installer again with --dir /srv/pp");
      expect(custom).toContain("install.sh --uninstall --dir /srv/pp");
      expect(hints(summary, "/opt/pocketpve")).not.toContain("--dir");
    }
  });

  it("keeps everything when docker compose down fails", () => {
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app/.pocketpve-install"), "mode=docker\n");
    writeFileSync(join(dir, "app/docker-compose.yml"), "services: {}\n");
    const failed = uninstall("app", "docker() { return 1; }");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("nothing was removed");
    expect(failed.out).not.toContain("Container removed");
    expect(existsSync(join(dir, "app/docker-compose.yml"))).toBe(true);
  });

  it("takes --dir only as a plain path, and tidies its slashes", () => {
    const dirOf = (given: string) => bash("install.sh", `parse_args --dir '${given}'; echo "$DIR"`);
    expect(dirOf("/srv//pp///").out).toBe("/srv/pp\n");
    for (const given of ["/opt//", "//", "/opt/x/..", "/opt/./x", "/opt/pocket pve", "/opt/$(id)"]) expect(dirOf(given).code, given).toBe(1);
  });

  it("installs only into a folder that is empty or already its own", () => {
    mkdirSync(join(dir, "used/sub"), { recursive: true });
    mkdirSync(join(dir, "disk/lost+found"), { recursive: true });
    mkdirSync(join(dir, "own/data"), { recursive: true });
    writeFileSync(join(dir, "own/.pocketpve-install"), "mode=native\n");
    const at = (name: string) => bash("install.sh", `DIR="$T/${name}"; check_dir_free`);
    for (const name of ["missing", "disk", "own"]) expect(at(name).code, name).toBe(0);
    expect(at("used").err).toContain("is not empty");
  });

  it("does not install a second time beside a service that runs from another folder", () => {
    mkdirSync(join(dir, "units"));
    writeFileSync(join(dir, "units/pocketpve.service"), `[Service]\nWorkingDirectory=${dir}/custom/app\n`);
    const script = readFileSync(join(dir, "install.sh"), "utf8").replaceAll("/etc/systemd/system/", `${dir}/units/`);
    writeFileSync(join(dir, "install.sh"), script);
    const check = (at: string) => bash("install.sh", `DIR="$T/${at}"; check_unit_dir`);
    expect(check("custom").code).toBe(0);
    expect(check("default").err).toContain(`--dir ${dir}/custom`);
  });

  it("names the SSH target of an IPv6 host without brackets", () => {
    const out = bash("install.sh", `PVE_HOST='[2001:db8::1]'; hint_host; echo "$PVE_HOST"`).out;
    expect(out).toBe("2001:db8::1\n");
  });

  it("keeps an image of the owner's own choosing on an upgrade", () => {
    const image = (was: string, set = "") =>
      bash("install.sh", `DIR="$T"; write_compose ${was}; ${set} pick_image; echo "$IMAGE_PICKED"`).out.trim();
    expect(image("registry.example.lan/pocketpve:1.0")).toBe("registry.example.lan/pocketpve:1.0");
    expect(image("ghcr.io/ibnuh/pocketpve:0.2.1")).toBe("ghcr.io/ibnuh/pocketpve:edge");
    expect(image("registry.example.lan/pocketpve:1.0", "REF=v1.2.3;")).toBe("ghcr.io/ibnuh/pocketpve:1.2.3");
    expect(image("registry.example.lan/pocketpve:1.0", "IMAGE=other:2;")).toBe("other:2");
  });

  it("adds port 8006 to a bare address, IPv6 in brackets included", () => {
    const given = ["pve.example.lan", "[2001:db8::1]", "[2001:db8::1]:443", "192.0.2.7:443"];
    const r = bash("install.sh", given.map((url) => `normalize_url '${url}'; echo`).join("\n"));
    expect(r.out.trim().split("\n")).toEqual(["https://pve.example.lan:8006", "https://[2001:db8::1]:8006", "https://[2001:db8::1]:443", "https://192.0.2.7:443"]);
  });

  it.each(["summary_native", "summary_docker"])("says in %s that the Proxmox connection test failed, and only then", (summary) => {
    const run = (healthOk: number) =>
      bash("install.sh", `DIR=/opt/x SYSTEMD=1 PVE_HOST=pve.example.lan; hint_host() { :; }; print_access() { :; }; as_svc() { :; }; ${summary} 127.0.0.1 8600 ${healthOk}`);
    const failed = run(0);
    expect(failed.code, failed.err).toBe(0);
    expect(failed.out).toMatch(/The Proxmox connection test failed: see the warning above\.[^\n]*\n\n[^\n]*Next: HTTPS/);
    expect(failed.out).toContain("tailscale serve --bg 8600");
    expect(run(1).out).not.toContain("connection test failed");
  });

  // Everything that would touch the machine is stubbed, and the first write ends the run.
  it.each(["install_native", "install_docker"])("in %s asks for settings on a first install and keeps them on an upgrade", (install) => {
    const run = (fresh: number) =>
      bash(
        "install.sh",
        `DIR="$T/opt" FRESH=${fresh}
         id() { echo 0; }; have() { return 0; }; docker() { :; }; check_os() { :; }; apt_install() { :; }
         collect_config() { echo asked; }; check_existing_env() { echo checked; }
         mkdir() { echo writes; exit 0; }
         ${install}`,
      );
    const first = run(1);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toMatch(/asked\nwrites\n$/);
    expect(first.out).not.toContain("checked");
    const upgrade = run(0);
    expect(upgrade.out).toMatch(/Upgrading the existing install in [^\n]*\nchecked\n[^\n]*Keeping [^\n]*\.env as it is\.\nwrites\n$/);
    expect(upgrade.out).not.toContain("asked");
  });
});

describe("install.sh on/off switches", () => {
  // .env of an earlier install that check_existing_env accepts, plus `line`.
  function upgrade(line: string, mode = "native") {
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, "app/.env"), `APP_PASSWORD=long-enough-password\nSESSION_SECRET=0123456789abcdef0123456789abcdef\n${line}\n`);
    return bash("install.sh", `DIR="$T/app" MODE=${mode}; check_existing_env`);
  }

  // Both readers of the .env it writes strip quotes and comments: Node (service) and Compose (--docker).
  it("accepts on, off and nothing, however Node or Compose reads them", () => {
    for (const line of ["READ_ONLY=1", 'READ_ONLY="1"', "export OIDC_ONLY = 'Yes' # why", "ACTIVITY_LOG=off", "PVE_INSECURE=", "#READ_ONLY=maybe", "READ_ONLY=maybe\nREAD_ONLY=true"]) {
      for (const mode of ["native", "docker"]) {
        const r = upgrade(line, mode);
        expect(r.code, `${line}: ${r.err}`).toBe(0);
      }
    }
  });

  it("stops an upgrade on any other value, naming the setting", () => {
    for (const name of ["READ_ONLY", "ALLOW_ACCESS_WRITES", "AUTH_REQUIRE_2FA", "OIDC_ONLY", "PVE_INSECURE", "ACTIVITY_LOG"]) {
      for (const line of [`${name}=enabled`, `${name}='"1"'`, `${name}=1\n${name}=2`]) {
        const r = upgrade(line);
        expect(r.code, line).toBe(1);
        expect(r.err).toContain(name);
        expect(r.err).toContain("Nothing was changed");
      }
    }
    // Compose takes a "#" for a comment only after a space; Node always does.
    expect(upgrade("READ_ONLY=1#x").code).toBe(0);
    expect(upgrade("READ_ONLY=1#x", "docker").code).toBe(1);
  });

  it("does not write one on a first install", () => {
    const r = bash("install.sh", "check_optional_env", { READ_ONLY: "maybe" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("READ_ONLY");
  });
});
