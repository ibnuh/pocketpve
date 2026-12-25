import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_APPROVAL } from "./agents/policy.ts";
import { AgentStore } from "./agents/tokens.ts";
import { summarise } from "./activity/describe.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createConsoles, parseTermTarget } from "./console.ts";
import {
  CHECK_SCRIPT,
  CT_CONCURRENCY,
  LIST_SCRIPT,
  createCtUpdates,
  createLimit,
  parseCtReport,
  pctCommand,
  runCt,
  shellQuote,
  type CtRun,
} from "./ct-updates.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { PveError, type Pve } from "./pve.ts";
import { signSession } from "./session.ts";
import { createShells, hasPython } from "./shell.ts";
import type { ActivityInput } from "./activity/types.ts";
import type { ActivityLog } from "./activity/log.ts";
import { cpuTimer } from "./test-cpu.ts";

const NOW = 1_800_000_000_000;

const SIMULATED = `Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages have been kept back:
  linux-image-amd64 nginx
The following upgrades have been deferred due to phasing:
  snapd
The following NEW packages will be installed:
  libfoo1
The following packages will be upgraded:
  libssl3 openssl tzdata
3 upgraded, 1 newly installed, 1 to remove and 3 not upgraded.
Inst tzdata [2024a-0+deb12u1] (2024b-0+deb12u1 Debian:12.8/stable, Debian:12-updates/stable-updates [all])
Inst libssl3 [3.0.14-1~deb12u1] (3.0.15-1~deb12u1 Debian-Security:12/stable-security [amd64]) []
Inst openssl [3.0.14-1~deb12u1] (3.0.15-1~deb12u1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Inst libfoo1 (1:1.2.3+dfsg-4 Docker CE:bookworm [amd64])
Remv libfoo0 [1.0-1]
Conf tzdata (2024b-0+deb12u1 Debian:12.8/stable [all])
`;

const report = (simulated: string, before = "@@lists\n@@stamp 1700000000\n@@stamp 1700000100\n@@stamp 1600000000") =>
  `${before}\n@@simulate\n${simulated}@@exit 0\n@@end\n`;

describe("pctCommand", () => {
  it("is fixed words around the container id", () => {
    expect(pctCommand(101, "upgrade")).toEqual(["pct", "exec", "101", "--", "env", "LC_ALL=C.UTF-8", "apt-get", "dist-upgrade"]);
    // The host's own limit, a little over what the container's limits add up to (the upgrade above has none).
    expect(pctCommand(101, "list")).toEqual(["timeout", "-k", "5", "50", "pct", "exec", "101", "--", "sh", "-c", `'${LIST_SCRIPT}'`]);
    expect(pctCommand(101, "check").slice(0, 6)).toEqual(["timeout", "-k", "5", "205", "pct", "exec"]);
    expect(pctCommand(999_999_999, "check").slice(-1)).toEqual([`'${CHECK_SCRIPT}'`]);
  });
  it("refuses everything that is not a container id", () => {
    const hostile: unknown[] = [
      "101", "101; reboot", "101 -- sh", "$(reboot)", "`id`", "101\nreboot", -101, 0, 99, 101.5, NaN, Infinity, 1e21, 1_000_000_000,
      null, undefined, [101], { toString: () => "101" },
    ];
    for (const v of hostile) for (const op of ["list", "check", "upgrade"] as const) expect(() => pctCommand(v as number, op)).toThrow("not a container id");
  });
  it("keeps the scripts free of single quotes, and only the check refreshes the lists", () => {
    expect(LIST_SCRIPT).not.toContain("'");
    expect(CHECK_SCRIPT).not.toContain("'");
    expect(LIST_SCRIPT).not.toMatch(/apt-get[^\n]* update/);
    expect(CHECK_SCRIPT).toMatch(/apt-get -o APT::Update::Error-Mode=any update/);
    expect(LIST_SCRIPT).toContain("apt-get -s ");
    expect(LIST_SCRIPT).toContain("Dir::Cache::pkgcache= ");
    expect(LIST_SCRIPT).toContain("export LC_ALL=C LANG=C");
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});

describe("parseCtReport", () => {
  it("reads versions, security, held and removed packages", () => {
    const r = parseCtReport(report(SIMULATED, "@@reboot\n@@lists\n@@stamp 1700000000\n@@stamp 1700000100"), NOW);
    expect(r.status).toBe("ok");
    expect(r.packages).toEqual([
      { name: "libssl3", from: "3.0.14-1~deb12u1", to: "3.0.15-1~deb12u1", security: true },
      { name: "openssl", from: "3.0.14-1~deb12u1", to: "3.0.15-1~deb12u1", security: true },
      { name: "libfoo1", from: null, to: "1:1.2.3+dfsg-4", security: false },
      { name: "tzdata", from: "2024a-0+deb12u1", to: "2024b-0+deb12u1", security: false },
    ]);
    expect(r.security).toBe(2);
    expect(r.held).toEqual(["linux-image-amd64", "nginx", "snapd"]);
    expect(r.removed).toEqual(["libfoo0"]);
    expect([r.rebootRequired, r.listsAt, r.warning]).toEqual([true, 1_700_000_100_000, undefined]);
  });
  it("says up to date, unsupported or no lists", () => {
    const none = parseCtReport(report("Reading package lists...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n"), NOW);
    expect([none.status, none.packages, none.rebootRequired]).toEqual(["ok", [], false]);
    expect(parseCtReport("@@unsupported\n@@end\n", NOW).status).toBe("unsupported");
    expect(parseCtReport(report("", ""), NOW).status).toBe("no-lists");
  });
  it("reports failures of apt, keeping the list when only the update failed", () => {
    const failed = parseCtReport("@@lists\n@@simulate\nE: dpkg was interrupted, you must manually run 'dpkg --configure -a'\n@@exit 100\n@@end", NOW);
    expect([failed.status, failed.error]).toEqual(["error", "dpkg was interrupted, you must manually run 'dpkg --configure -a'"]);
    const offline = parseCtReport(report(SIMULATED, "Err:1 http://deb.debian.org bookworm InRelease\nE: Failed to fetch http://deb.debian.org\n@@update 100\n@@lists\n@@stamp 1700000000"), NOW);
    expect([offline.status, offline.packages.length, offline.listsAt]).toEqual(["ok", 4, 1_700_000_000_000]);
    expect(offline.warning).toBe("apt-get update failed. Failed to fetch http://deb.debian.org");
    expect(parseCtReport(report("", "@@update 0\n@@lists"), NOW).listsAt).toBe(NOW);
    expect(parseCtReport(report("", "@@update 124\n@@lists"), NOW).warning).toBe("apt-get update failed (timed out).");
  });
  it("does not trust what the container prints", () => {
    for (const bad of ["", "\n\n", "garbage\x00\x1b[31m", "@@unsupported", report(SIMULATED).replace("@@end\n", ""), "@@end"])
      expect([bad, parseCtReport(bad, NOW).status]).toEqual([bad, "error"]);
    const r = parseCtReport(
      report(
        [
          "Inst <img/src=x> [1] (2 Debian:12 [all])",
          "Inst good [1;rm -rf /] (2 Debian:12 [all])",
          "Inst good (2$(reboot) Debian:12 [all])",
          "\x1b[31mInst \x07colour [1.0] (1.1 Debian:12 [all])\x1b[0m",
          "Inst colour [1.0] (9.9 Debian:12 [all])",
          "Paquet les plus récents",
          "",
        ].join("\n"),
        "@@lists\n@@stamp 99999999999999999\n@@stamp 99999999999",
      ),
      NOW,
    );
    expect(r.packages).toEqual([{ name: "colour", from: "1.0", to: "1.1", security: false }]);
    expect(r.listsAt).toBe(NOW);
  });
  it("caps the number of packages", () => {
    const hostile = Array(500).fill(`Inst a [1] (${"1".repeat(1980)}`).join("\n");
    const cpu = cpuTimer();
    expect(parseCtReport(report(`${hostile}\n`), NOW).packages).toEqual([]);
    expect(cpu()).toBeLessThan(300); // 1300 ms with a backtracking pattern
    const many = Array.from({ length: 5000 }, (_, i) => `Inst p${i} [1] (2 Debian:12 [all])`).join("\n");
    expect(parseCtReport(report(`${many}\n`), NOW).packages).toHaveLength(2000);
  });
});

/** `ssh` as sshd sees it: options, the target, then everything joined and parsed by a shell.
 *  `pct exec` logs what it got and runs it; `apt-get` pretends. */
let dir: string;
const oldPath = process.env.PATH;
const calls = () => readFileSync(join(dir, "pct.log"), "utf8").split("\n").filter(Boolean);
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pp-ct-"));
  const bin = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  bin("ssh", 'while [ $# -gt 0 ]; do case "$1" in -o|-p) shift 2;; -tt) shift;; --) shift; break;; *) exit 98;; esac; done\nshift\nexec sh -c "$*"');
  bin(
    "pct",
    `echo "$1 $2 $3 $4 $#" >> '${dir}/pct.log'\n[ "$1" = exec ] && [ "$3" = -- ] || exit 97\nexport FAKE_CT="$2"\nshift 3\nexec "$@"`,
  );
  bin(
    "apt-get",
    [
      'echo "apt $FAKE_CT $LC_ALL $*" >> ' + `'${dir}/pct.log'`,
      'case "$FAKE_CT:$*" in',
      "  105:*) sleep 30 ;;",
      "  106:*) yes spam ;;",
      '  *:*" update") echo "Hit:1 http://deb.debian.org bookworm InRelease" ;;',
      '  *:-s*) echo "Inst curl [8.0-1] (8.0-2 Debian-Security:12/stable-security [amd64])" ;;',
      '  *:dist-upgrade) echo "Setting up curl (8.0-2) ..." ;;',
      "esac",
    ].join("\n"),
  );
  writeFileSync(join(dir, "pct.log"), "");
  process.env.PATH = `${dir}:${oldPath}`;
});
afterAll(() => {
  process.env.PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => writeFileSync(join(dir, "pct.log"), ""));

describe("over a fake ssh and pct", () => {
  it("passes the script through the host's shell as one word", async () => {
    const out = await runCt("root@pve.test", null, pctCommand(101, "list"), 20_000);
    expect(calls()[0]).toBe("exec 101 -- sh 6");
    expect(calls()[1]).toBe("apt 101 C -s -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= dist-upgrade");
    const r = parseCtReport(out, NOW);
    // The real machine's /var/lib/apt decides between these two.
    expect(["ok", "no-lists"]).toContain(r.status);
    if (r.status === "ok") expect(r.packages).toEqual([{ name: "curl", from: "8.0-1", to: "8.0-2", security: true }]);
  });
  it("updates the lists first when asked to check", async () => {
    await runCt("root@pve.test", 2222, pctCommand(102, "check"), 20_000);
    expect(calls().slice(1).map((l) => l.split(" ").at(-1))).toEqual(["update", "dist-upgrade"]);
  });
  it("gives up on a container that hangs or floods", async () => {
    await expect(runCt("root@pve.test", null, pctCommand(105, "list"), 500)).rejects.toThrow("did not answer in time");
    await expect(runCt("root@pve.test", null, pctCommand(106, "list"), 20_000)).rejects.toThrow("too much output");
  });
});

const rows = [
  { type: "lxc", vmid: 101, name: "web", node: "pve", status: "running" },
  { type: "lxc", vmid: 102, name: "db", node: "pve", status: "running" },
  { type: "lxc", vmid: 103, name: "vault", node: "pve", status: "running" },
  { type: "lxc", vmid: 104, name: "stopped", node: "pve", status: "stopped" },
  { type: "lxc", vmid: 107, name: "elsewhere", node: "pve2", status: "running" },
  { type: "lxc", vmid: 108, name: "tmpl", node: "pve", status: "running", template: 1 },
  { type: "qemu", vmid: 200, name: "vm", node: "pve", status: "running" },
  { type: "lxc", vmid: "109; reboot", name: "evil", node: "pve", status: "running" },
];
const pve: Pve = {
  request: async () => ({ status: 200, data: rows }),
  websocket: () => {
    throw new Error("not used");
  },
  localNode: async () => "pve",
  close: async () => {},
};

const env = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!t",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "test-password-1",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
  PROTECTED_VMIDS: "103",
};

describe("createCtUpdates", () => {
  const answer = report(SIMULATED);
  function make(run?: CtRun) {
    const ran: string[] = [];
    let now = NOW;
    const ct = createCtUpdates({
      target: "root@pve.test",
      pve,
      protectedVmids: [103],
      now: () => now,
      run: async (t, p, command, timeout) => {
        ran.push(`${command[command.indexOf("exec") + 1]} ${command.at(-1)!.includes(" update ") ? "check" : "list"}`);
        return run ? run(t, p, command, timeout) : answer;
      },
    });
    return { ct, ran, later: (ms: number) => (now += ms) };
  }

  it("lists the running containers of the SSH node only, without running anything", async () => {
    const { ct, ran } = make();
    const list = await ct.list();
    expect(list.containers.map((c) => [c.vmid, c.protected, c.result])).toEqual([[101, false, null], [102, false, null], [103, true, null]]);
    expect([list.available, list.node, ran]).toEqual([true, "pve", []]);
    for (const vmid of [104, 107, 108, 200, 999]) expect(await ct.find(vmid)).toBeNull();
    expect((await ct.find(101))?.name).toBe("web");
  });
  it("is unavailable without SSH or without knowing the node", async () => {
    expect(await createCtUpdates({ target: null, pve, protectedVmids: [] }).list()).toMatchObject({ available: false, reason: "no-ssh" });
    const lost = createCtUpdates({ target: "root@x", pve: { ...pve, localNode: async () => null }, protectedVmids: [] });
    expect(await lost.list()).toMatchObject({ available: false, reason: "no-node" });
    expect(await lost.find(101)).toBeNull();
  });
  it("caches reads for a while, and re-reads on request, after invalidate or after an error", async () => {
    const { ct, ran, later } = make();
    const web = (await ct.find(101))!;
    await Promise.all([ct.read(web), ct.read(web)]);
    await ct.read(web);
    expect(ran).toEqual(["101 list"]);
    await ct.read(web, true);
    later(11 * 60_000);
    await ct.read(web);
    ct.invalidate(101);
    await ct.read(web);
    expect(ran).toHaveLength(4);
    expect((await ct.list()).containers[0]!.result?.packages).toHaveLength(4);

    const broken = make(async () => Promise.reject(new Error("ssh: connect to host pve: timed out\x1b[0m")));
    expect(await broken.ct.read(web)).toMatchObject({ status: "error", error: "ssh: connect to host pve: timed out" });
    await broken.ct.read(web);
    expect(broken.ran).toHaveLength(2);
  });
  it("runs a check after a read that is under way, and a few containers at a time", async () => {
    let active = 0;
    let most = 0;
    const { ct, ran } = make(async () => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return answer;
    });
    const web = (await ct.find(101))!;
    await Promise.all([ct.read(web), ct.check(web), ct.check(web)]);
    expect(ran).toEqual(["101 list", "101 check"]);
    await Promise.all(Array.from({ length: 12 }, (_, i) => ct.check({ vmid: 200 + i, name: "", protected: false })));
    expect(most).toBe(CT_CONCURRENCY);
  });
  it("frees the slot when work fails", async () => {
    const limit = createLimit(1);
    await expect(limit(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await limit(async () => 1)).toBe(1);
  });
});

function setup(extra: Record<string, string> = {}) {
  const config = loadConfig({ ...env, SSH_TARGET: "root@pve.test", ...extra });
  const recorded: ActivityInput[] = [];
  const agentStore = AgentStore.memory();
  const hosts = createHostRegistry([makeHost(config.hosts[0]!, { pve })]);
  const activity = { record: (e: ActivityInput) => void recorded.push(e) } as unknown as ActivityLog;
  const app = createApp({ config, hosts, agentStore, activity, vnc: async () => ({ id: "", password: "" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (method: string, path: string, headers: Record<string, string> = { cookie, "x-requested-with": "pocketpve" }) =>
    app.request(path, { method, headers }, { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage });
  return { config, app, hosts, send, cookie, agentStore, recorded };
}
const json = async (r: Response) => (await r.json()) as Record<string, any>;

describe("/api/host/updates", () => {
  it("lists, reads and checks, and records the check with the guest's name", async () => {
    const { send, recorded } = setup();
    expect((await json(await send("GET", "/api/host/updates"))).containers).toHaveLength(3);
    const read = await json(await send("GET", "/api/host/updates/101"));
    // The script really runs here, so the flag is that of the computer running the tests.
    expect([read.vmid, read.name, typeof read.result.rebootRequired]).toEqual([101, "web", "boolean"]);
    expect((await send("POST", "/api/host/updates/101/check")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(recorded).toMatchObject([{ kind: "config", action: "guest.apt-update", ok: true, node: "pve", guest: { type: "lxc", vmid: 101, name: "web" } }]);
    expect(summarise({ id: 1, ts: 0, ...recorded[0]! })).toBe("Checked for updates in CT 101 web on pve.test");
  });
  it("needs a session and the CSRF header, and a same-origin Origin", async () => {
    const { send, cookie } = setup();
    expect((await send("GET", "/api/host/updates", {})).status).toBe(401);
    expect((await send("GET", "/api/host/updates/101", {})).status).toBe(401);
    expect((await send("POST", "/api/host/updates/101/check", { cookie })).status).toBe(403);
    expect((await send("POST", "/api/host/updates/101/check", { cookie, "x-requested-with": "pocketpve", origin: "https://evil.example", host: "pp" })).status).toBe(403);
    expect(calls()).toEqual([]);
  });
  it("runs nothing for ids that are not the host's running containers", async () => {
    const { send } = setup();
    for (const id of ["104", "107", "108", "200", "999"]) expect((await send("GET", `/api/host/updates/${id}`)).status).toBe(404);
    for (const id of ["101;reboot", "101%20--%20sh", "%24(reboot)", "0101", "-1", "1"]) {
      expect((await send("GET", `/api/host/updates/${id}`)).status).toBe(400);
      expect((await send("POST", `/api/host/updates/${id}/check`)).status).toBe(400);
    }
    expect(calls()).toEqual([]);
  });
  it("only reads a protected container", async () => {
    const { send } = setup();
    expect((await send("GET", "/api/host/updates/103")).status).toBe(200);
    writeFileSync(join(dir, "pct.log"), "");
    const res = await send("POST", "/api/host/updates/103/check");
    expect([res.status, (await json(res)).message]).toEqual([403, "CT 103 is protected (PROTECTED_VMIDS): PocketPVE only reads it"]);
    expect(calls()).toEqual([]);
  });
  it("refuses a check in read-only mode, and everything without SSH_TARGET", async () => {
    const ro = setup({ READ_ONLY: "1" });
    expect((await ro.send("POST", "/api/host/updates/101/check")).status).toBe(403);
    expect((await ro.send("GET", "/api/host/updates/101")).status).toBe(200);
    const none = setup({ SSH_TARGET: "" });
    expect(await json(await none.send("GET", "/api/host/updates"))).toMatchObject({ available: false, reason: "no-ssh" });
    expect((await none.send("GET", "/api/host/updates/101")).status).toBe(400);
    expect((await none.send("POST", "/api/host/updates/101/check")).status).toBe(400);
  });
  it("is closed to agent tokens, whatever their scope", async () => {
    const { send, agentStore } = setup();
    const made = await agentStore.create({ name: "a", scope: "admin", hosts: null, guests: null, ratePerMin: 60, approval: DEFAULT_APPROVAL, approvalTimeoutMin: 10, expiresAt: null });
    if ("error" in made) throw new Error(made.error);
    const bearer = { authorization: `Bearer ${made.secret}` };
    for (const [method, path] of [["GET", "/api/host/updates"], ["GET", "/api/host/updates/101"], ["POST", "/api/host/updates/101/check"]] as const)
      expect((await send(method, path, bearer)).status).toBe(403);
    expect(calls()).toEqual([]);
  });
});

describe.skipIf(!hasPython())("the update terminal", () => {
  let server: Server;
  let url: string;
  let ctx: ReturnType<typeof setup>;
  let consoles: ReturnType<typeof createConsoles>;
  let readOnly: ReturnType<typeof createConsoles>;
  let roServer: Server;
  const recorded: ActivityInput[] = [];

  const listen = async (c: ReturnType<typeof createConsoles>) => {
    const s = createServer().on("upgrade", c.handleUpgrade);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return s;
  };
  const wsUrl = (s: Server) => `ws://127.0.0.1:${(s.address() as AddressInfo).port}/api/console/term?`;

  beforeAll(async () => {
    const config = loadConfig({ ...env, SSH_TARGET: "root@pve.test" });
    const ctUpgrades = createShells({ max: 1, name: "Update", sizeWaitMs: 50 });
    const hosts = createHostRegistry([makeHost(config.hosts[0]!, { pve, ctUpgrades })]);
    ctx = { config } as ReturnType<typeof setup>;
    consoles = createConsoles(config, hosts, {}, { record: (e) => void recorded.push(e) });
    server = await listen(consoles);
    url = wsUrl(server);
    readOnly = createConsoles(loadConfig({ ...env, SSH_TARGET: "root@pve.test", READ_ONLY: "1" }), hosts);
    roServer = await listen(readOnly);
  });
  afterAll(() => {
    consoles.closeAll();
    readOnly.closeAll();
    server.close();
    roServer.close();
  });

  function open(query: string, base = url, headers: Record<string, string> = {}) {
    const ws = new WebSocket(base + query, {
      headers: { cookie: `pp_session=${signSession(ctx.config.sessionKey)}`, ...headers },
      origin: base.replace("ws:", "http:").split("/api")[0]!,
    });
    return new Promise<{ control: { type: string; message?: string }[]; output: string; status?: number }>((resolve) => {
      const control: { type: string; message?: string }[] = [];
      let output = "";
      ws.on("message", (d, binary) => (binary ? (output += d.toString()) : control.push(JSON.parse(d.toString()))));
      ws.on("error", () => {});
      ws.on("unexpected-response", (_req, res) => resolve({ control, output, status: res.statusCode! }));
      ws.on("close", () => resolve({ control, output }));
    });
  }

  it("parses a target only with a container id", () => {
    const parse = (s: string) => parseTermTarget(new URLSearchParams(s));
    expect(parse("kind=ct-upgrade&node=pve&vmid=101")).toEqual({ kind: "ct-upgrade", node: "pve", vmid: 101 });
    for (const bad of ["kind=ct-upgrade&node=pve", "kind=ct-upgrade&node=pve&vmid=101;reboot", "kind=ct-upgrade&node=pve&vmid=1%202"])
      expect(parse(bad)).toBeNull();
  });
  it("runs the fixed upgrade in the container, says how it ended and logs the guest", async () => {
    const res = await open("kind=ct-upgrade&node=pve&vmid=101");
    expect(res.control).toEqual([{ type: "ready" }]);
    expect(res.output).toContain("Setting up curl (8.0-2) ...");
    expect(res.output).toContain("apt-get dist-upgrade in CT 101 finished");
    expect(calls()).toEqual(["exec 101 -- env 7", "apt 101 C.UTF-8 dist-upgrade"]);
    expect(recorded.find((e) => e.action === "console.open")).toMatchObject({ guest: { type: "lxc", vmid: 101, name: "web" }, fields: { term: "ct-upgrade" } });
  });
  it("refuses protected, stopped, foreign and unknown containers, and another node", async () => {
    for (const [q, message] of [
      ["node=pve&vmid=103", /protected/],
      ["node=pve&vmid=104", /not a running container/],
      ["node=pve&vmid=107", /not a running container/],
      ["node=pve&vmid=200", /not a running container/],
      ["node=pve2&vmid=101", /not a running container/],
    ] as const) {
      const res = await open(`kind=ct-upgrade&${q}`);
      expect(res.control[0]?.message).toMatch(message);
    }
    expect(calls()).toEqual([]);
  });
  it("says why when the container cannot be looked up", async () => {
    const down: Pve = { ...pve, request: async () => Promise.reject(new PveError(502, "connect ECONNREFUSED")) };
    const hosts = createHostRegistry([makeHost(ctx.config.hosts[0]!, { pve: down, ctUpgrades: createShells({ max: 1, name: "Update" }) })]);
    const broken = createConsoles(ctx.config, hosts);
    const s = await listen(broken);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await open("kind=ct-upgrade&node=pve&vmid=101", wsUrl(s));
      expect(res.control[0]?.message).toBe("Cannot look up CT 101: connect ECONNREFUSED");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("connect ECONNREFUSED"));
    } finally {
      warn.mockRestore();
      broken.closeAll();
      s.close();
    }
  });
  it("is refused in read-only mode, for agent tokens and without a session", async () => {
    expect((await open("kind=ct-upgrade&node=pve&vmid=101", wsUrl(roServer))).status).toBe(403);
    expect((await open("kind=ct-upgrade&node=pve&vmid=101", url, { cookie: "", authorization: "Bearer ppa_x" })).status).toBe(401);
    expect(calls()).toEqual([]);
  });
});
