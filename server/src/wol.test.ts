import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { PveError, type Pve } from "./pve.ts";
import { signSession } from "./session.ts";
import { RELAY_SCRIPT, createWaker, magicPacket, normalizeMac, relayCommand, sendLocal, wolFromEnv, wolFromFile } from "./wol.ts";

const MAC = "74:56:3C:3D:36:74";

describe("normalizeMac", () => {
  it("accepts the usual spellings", () => {
    expect(normalizeMac("74:56:3c:3d:36:74")).toBe(MAC);
    expect(normalizeMac("74-56-3C-3D-36-74")).toBe(MAC);
    expect(normalizeMac(" 74563c3d3674 ")).toBe(MAC);
  });
  it("refuses anything else", () => {
    for (const bad of [
      "",
      "74:56:3c:3d:36",
      "74:56:3c:3d:36:74:00",
      "74:56-3c:3d:36:74", // mixed separators
      "7456.3c3d.3674",
      "74:56:3c:3d:36:7g",
      "74:56:3c:3d:36:74; reboot",
      "-o ProxyCommand=x",
      "00:00:00:00:00:00",
      "FF:FF:FF:FF:FF:FF", // broadcast
      "01:00:5E:00:00:01", // multicast
    ])
      expect(normalizeMac(bad), bad).toBeNull();
  });
});

describe("magicPacket", () => {
  it("is 6 x 0xFF and the MAC 16 times", () => {
    const p = magicPacket("74:56:3c:3d:36:74");
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6).equals(Buffer.alloc(6, 0xff))).toBe(true);
    const mac = Buffer.from("74563c3d3674", "hex");
    for (let i = 0; i < 16; i++) expect(p.subarray(6 + i * 6, 12 + i * 6).equals(mac)).toBe(true);
  });
  it("refuses a bad MAC", () => {
    expect(() => magicPacket("nope")).toThrow(/invalid MAC/);
  });
});

describe("wol config", () => {
  const file = (v: unknown) => {
    const problems: string[] = [];
    return { wol: wolFromFile(v, 'host "a"', problems), problems };
  };
  it("reads a local and a relay setup with defaults", () => {
    expect(file({ mac: "74:56:3c:3d:36:74" })).toEqual({
      wol: { mac: MAC, broadcast: "255.255.255.255", port: 9, via: null, interface: null },
      problems: [],
    });
    expect(file({ mac: MAC, broadcast: "10.20.0.255", port: 7 }).wol).toMatchObject({ broadcast: "10.20.0.255", port: 7 });
    expect(file({ mac: MAC, via: "root@pi.lan", interface: "eth0" }).wol).toMatchObject({ via: "root@pi.lan", interface: "eth0" });
    expect(file(undefined)).toEqual({ wol: null, problems: [] });
  });
  it("names every problem", () => {
    expect(file("aa:bb").problems).toEqual([expect.stringMatching(/wol must be an object/)]);
    expect(file({}).problems).toEqual([expect.stringMatching(/wol.mac is required/)]);
    expect(file({ mac: "zz", macc: 1 }).problems).toEqual([
      expect.stringMatching(/unknown key "wol.macc"/),
      expect.stringMatching(/wol.mac must be a MAC/),
    ]);
    expect(file({ mac: MAC, broadcast: "10.20.0.0/24" }).problems).toEqual([expect.stringMatching(/wol.broadcast must be an IPv4/)]);
    expect(file({ mac: MAC, broadcast: "ff02::1" }).problems).toHaveLength(1);
    expect(file({ mac: MAC, port: 70000 }).problems).toEqual([expect.stringMatching(/wol.port must be a number/)]);
    expect(file({ mac: MAC, port: "9; x" }).problems).toHaveLength(1);
    expect(file({ mac: MAC, port: true }).problems).toEqual([expect.stringMatching(/wol.port must be a number/)]);
    expect(file({ mac: MAC, via: "-oProxyCommand=x" }).problems).toEqual([expect.stringMatching(/wol.via must look like user@host/)]);
    expect(file({ mac: MAC, via: "pi.lan" }).problems).toHaveLength(1);
    expect(file({ mac: MAC, via: "root@pi.lan", broadcast: "10.0.0.255" }).problems).toEqual([expect.stringMatching(/must be empty/)]);
    expect(file({ mac: MAC, interface: "eth0" }).problems).toEqual([expect.stringMatching(/only applies with/)]);
    expect(file({ mac: MAC, via: "root@pi", interface: "eth0;reboot" }).problems).toEqual([expect.stringMatching(/interface name/)]);
    expect(file({ mac: MAC, via: "root@pi", interface: "-i" }).problems).toHaveLength(1);
  });
  it("reads WOL_* and requires WOL_MAC once any is set", () => {
    const env = (e: Record<string, string>) => {
      const problems: string[] = [];
      return { wol: wolFromEnv((n) => e[n], problems), problems };
    };
    expect(env({})).toEqual({ wol: null, problems: [] });
    expect(env({ WOL_MAC: MAC, WOL_BROADCAST: "10.20.0.255" }).wol).toMatchObject({ mac: MAC, broadcast: "10.20.0.255", via: null });
    expect(env({ WOL_MAC: MAC, WOL_VIA: "root@pi", WOL_INTERFACE: "eth0" }).wol).toMatchObject({ via: "root@pi", interface: "eth0" });
    expect(env({ WOL_BROADCAST: "10.20.0.255" }).problems).toEqual([expect.stringMatching(/WOL_MAC is required/)]);
    expect(env({ WOL_MAC: "x" }).problems).toEqual(["WOL_MAC must be a MAC address like AA:BB:CC:DD:EE:FF"]);
  });
  it("is part of loadConfig, and WOL_* clashes with HOSTS_FILE", () => {
    const base = {
      PVE_URL: "https://pve.test:8006",
      PVE_TOKEN_ID: "root@pam!test",
      PVE_TOKEN_SECRET: "secret",
      APP_PASSWORD: "correct horse",
      SESSION_SECRET: "0123456789abcdef".repeat(3),
    };
    expect(loadConfig(base).hosts[0]!.wol).toBeNull();
    expect(loadConfig({ ...base, WOL_MAC: MAC }).hosts[0]!.wol?.mac).toBe(MAC);
    expect(() => loadConfig({ ...base, WOL_MAC: "nope" })).toThrow(/WOL_MAC must be a MAC/);

    const dir = mkdtempSync(join(tmpdir(), "wol-"));
    try {
      const path = join(dir, "hosts.json");
      const host = { id: "a", url: "https://a.test:8006", tokenId: "root@pam!t", tokenSecret: "s" };
      writeFileSync(path, JSON.stringify([{ ...host, wol: { mac: MAC, via: "root@pi" } }]));
      const fileEnv = { APP_PASSWORD: base.APP_PASSWORD, SESSION_SECRET: base.SESSION_SECRET, HOSTS_FILE: path };
      expect(loadConfig(fileEnv).hosts[0]!.wol).toMatchObject({ mac: MAC, via: "root@pi" });
      expect(() => loadConfig({ ...fileEnv, WOL_MAC: MAC })).toThrow(/WOL_MAC must be empty/);
      writeFileSync(path, JSON.stringify([{ ...host, wol: { mac: "bad" } }]));
      expect(() => loadConfig(fileEnv)).toThrow(/HOSTS_FILE host "a": wol.mac must be a MAC/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("relay command", () => {
  const dir = mkdtempSync(join(tmpdir(), "wol-relay-"));
  afterAll(() => rmSync(dir, { recursive: true }));

  it("is fixed but for the MAC and interface", () => {
    const argv = relayCommand({ mac: "74-56-3c-3d-36-74", interface: null });
    expect(argv).toEqual(["sh", "-c", `'${RELAY_SCRIPT}'`, "pocketpve-wol", MAC]);
    expect(relayCommand({ mac: MAC, interface: "vmbr0" }).at(-1)).toBe("vmbr0");
    expect(RELAY_SCRIPT).not.toContain("'");
    expect(() => relayCommand({ mac: "x; reboot", interface: null })).toThrow(/invalid MAC/);
    expect(() => relayCommand({ mac: MAC, interface: "a b" })).toThrow(/invalid interface/);
  });

  /** Runs the command the way the relay would: ssh joins argv with spaces, the login shell parses it. */
  function runOnFakeRelay(tools: string[], iface: string | null): string {
    const bin = mkdtempSync(join(dir, "bin-"));
    // Only the fake tools plus what the script itself needs: no real etherwake, wakeonlan or python3.
    for (const real of ["sh", "cat"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${real}`], { encoding: "utf8" }).trim(), join(bin, real));
    for (const tool of tools) {
      const body = tool === "python3" ? 'echo "$0 $*"; cat' : 'echo "$0 $*"';
      writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    const joined = relayCommand({ mac: MAC, interface: iface }).join(" ");
    return execFileSync("/bin/sh", ["-c", joined], { env: { PATH: bin }, encoding: "utf8" });
  }

  it("prefers etherwake with an interface, wakeonlan without, python3 otherwise", () => {
    expect(runOnFakeRelay(["etherwake", "wakeonlan", "python3"], "eth0")).toMatch(/^etherwake\n.*etherwake -i eth0 74:56:3C:3D:36:74\n$/);
    expect(runOnFakeRelay(["etherwake", "wakeonlan", "python3"], null)).toMatch(/^wakeonlan\n$/);
    const py = runOnFakeRelay(["python3"], null);
    expect(py).toMatch(/^python3\n.*python3 - 74:56:3C:3D:36:74 \n/);
    // The heredoc reaches python intact.
    expect(py).toContain('s.sendto(b"\\xff" * 6 + mac * 16, ("255.255.255.255", 9))');
    expect(runOnFakeRelay(["python3"], "vmbr0")).toMatch(/python3 - 74:56:3C:3D:36:74 vmbr0\n/);
  });

  it("fails with 127 when no tool is there", () => {
    expect(() => runOnFakeRelay([], null)).toThrow(/none of etherwake, wakeonlan or python3/);
  });
});

describe("createWaker", () => {
  it("runs the fixed command over ssh on the relay", async () => {
    const calls: unknown[][] = [];
    const wake = createWaker(
      { mac: MAC, broadcast: "255.255.255.255", port: 9, via: "root@pi", interface: null },
      { run: async (...args) => (calls.push(args), "python3\n") },
    );
    expect(await wake()).toEqual({ method: "relay", tool: "python3" });
    expect(calls).toEqual([["root@pi", null, relayCommand({ mac: MAC, interface: null }), 20_000]]);
  });
  it("sends locally without a relay", async () => {
    const sent: unknown[] = [];
    const wake = createWaker(
      { mac: MAC, broadcast: "10.20.0.255", port: 9, via: null, interface: null },
      { local: async (w) => void sent.push(w) },
    );
    expect(await wake()).toEqual({ method: "local" });
    expect(sent).toMatchObject([{ mac: MAC, broadcast: "10.20.0.255", port: 9 }]);
  });
});

describe("sendLocal", () => {
  it("sends the magic packet over UDP", async () => {
    const rx = createSocket("udp4");
    await new Promise<void>((r) => rx.bind(0, "127.0.0.1", r));
    const got = new Promise<Buffer>((r) => rx.once("message", r));
    await sendLocal({ mac: MAC, broadcast: "127.0.0.1", port: rx.address().port });
    expect((await got).equals(magicPacket(MAC))).toBe(true);
    rx.close();
  });
  it("rejects and closes the socket on a send error", async () => {
    await expect(sendLocal({ mac: MAC, broadcast: "127.0.0.1", port: 0 })).rejects.toThrow();
  });
});

describe("wake routes", () => {
  const env = {
    APP_PASSWORD: "correct horse",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  };
  function setup(opts: { readOnly?: boolean; down?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "wol-app-"));
    const path = join(dir, "hosts.json");
    const host = (id: string, extra = {}) => ({ id, url: `https://${id}.test:8006`, tokenId: "root@pam!t", tokenSecret: "s", ...extra });
    writeFileSync(path, JSON.stringify([host("a"), host("b", { wol: { mac: MAC } })]));
    const config = loadConfig({ ...env, HOSTS_FILE: path, ...(opts.readOnly ? { READ_ONLY: "1" } : {}) });
    rmSync(dir, { recursive: true });
    const woken: string[] = [];
    const pve = (id: string): Pve => ({
      request: async () => {
        if (opts.down) throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)");
        return { status: 200, data: { version: "9" } };
      },
      websocket: () => {
        throw new Error("not used");
      },
      localNode: async () => id,
      close: async () => {},
    });
    const app = createApp({
      config,
      hosts: createHostRegistry(
        config.hosts.map((h) =>
          makeHost(h, {
            pve: pve(h.id),
            wake: h.wol ? async () => (woken.push(h.id), { method: "local" as const }) : null,
            rebootRequired: { read: async () => ({}) as never, invalidate: () => {} },
          }),
        ),
      ),
      vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
      distDir: "/nonexistent",
    });
    const cookie = `pp_session=${signSession(config.sessionKey)}`;
    const send = (method: string, path: string, headers: Record<string, string> = {}) =>
      app.request(path, { method, headers: { cookie, "x-requested-with": "pocketpve", ...headers } });
    return { send, woken };
  }

  it("wakes the host named in the path", async () => {
    const { send, woken } = setup();
    const res = await send("POST", "/api/hosts/b/wake", { "x-pocketpve-host": "a" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, method: "local" });
    expect(woken).toEqual(["b"]);
  });
  it("is guarded", async () => {
    const { send, woken } = setup();
    expect((await send("POST", "/api/hosts/b/wake", { cookie: "" })).status).toBe(401);
    expect((await send("POST", "/api/hosts/b/wake", { "x-requested-with": "" })).status).toBe(403);
    expect((await send("POST", "/api/hosts/b/wake", { origin: "https://evil.test", host: "pp.test" })).status).toBe(403);
    expect((await send("GET", "/api/hosts/b/wake")).status).toBe(404);
    expect((await send("POST", "/api/hosts/zz/wake")).status).toBe(404);
    const none = await send("POST", "/api/hosts/a/wake");
    expect(none.status).toBe(400);
    expect(((await none.json()) as { message: string }).message).toMatch(/not configured/);
    expect(woken).toEqual([]);
    const ro = setup({ readOnly: true });
    expect((await ro.send("POST", "/api/hosts/b/wake")).status).toBe(403);
    expect(ro.woken).toEqual([]);
  });
  it("reports whether PVE answers", async () => {
    expect(await (await setup().send("GET", "/api/hosts/b/status")).json()).toEqual({ online: true });
    expect(await (await setup({ down: true }).send("GET", "/api/hosts/b/status")).json()).toEqual({ online: false });
    expect((await setup().send("GET", "/api/hosts/zz/status")).status).toBe(404);
  });
  it("lists wol among the host features", async () => {
    const me = (await (await setup().send("GET", "/api/auth/me")).json()) as { hosts: { features: { wol: boolean } }[] };
    expect(me.hosts.map((h) => h.features.wol)).toEqual([false, true]);
  });
});
