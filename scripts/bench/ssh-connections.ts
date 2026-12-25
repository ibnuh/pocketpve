// How many SSH connections the server opens to a host while nobody uses the app: the real server
// process, a mock Proxmox, and a real sshd of its own (own keys, a port the OS picks, no root) that
// answers the server's commands with fixed text instead of running them.
//
//   node scripts/bench/ssh-connections.ts
//
// Options: --root=<other checkout> (compare before and after)  --minutes=12
//          --no-sensors (the host has no lm-sensors)
//
// It takes the real minutes: the checks run once a minute, and that is what is counted. Needs sshd
// and ssh-keygen. Invented: a 20 ms round trip, 150 ms for each command, 20 ms for a Proxmox answer.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { makeWorld } from "./fixtures-server.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const MINUTES = Number(arg("minutes", "12"));
const SENSORS = !process.argv.includes("--no-sensors");

const dir = mkdtempSync("/tmp/pp-"); // short: the control socket's path has to fit
const children: ChildProcess[] = [];
process.on("exit", () => {
  for (const c of children) c.kill();
  rmSync(dir, { recursive: true, force: true });
});
const portOf = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
};
const freePort = async () => {
  const server = createServer();
  const port = await portOf(server);
  server.close();
  await once(server, "close");
  return port;
};

// The mock Proxmox.
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem"));
const { answers } = makeWorld();
const pvePort = await portOf(
  createHttps({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
    const answer = answers.get(decodeURIComponent(req.url!.replace("/api2/json/", "").split("?")[0]!));
    setTimeout(() => res.writeHead(answer ? 200 : 501, { "content-type": "application/json" }).end(answer ?? '{"data":null}'), 20);
  }),
);

// The host's sshd, and a proxy before it that counts connections and adds the round trip.
for (const key of ["host", "id"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, key)]);
const sensors = SENSORS ? `echo '{"coretemp-isa-0000":{"Package id 0":{"temp1_input":45}}}'` : "exit 127";
writeFileSync(
  join(dir, "remote"),
  `#!/bin/sh\nsleep 0.15\ncase "$SSH_ORIGINAL_COMMAND" in\nsensors*) ${sensors};;\n*reboot-required*) printf '@@kernel 7.0.14-28-pve\\n@@flag 0\\n@@end\\n';;\n*) exit 1;;\nesac\n`,
  { mode: 0o755 },
);
const sshdPort = await freePort();
writeFileSync(
  join(dir, "sshd_config"),
  `Port ${sshdPort}\nListenAddress 127.0.0.1\nHostKey ${dir}/host\nPidFile none\nAuthorizedKeysFile ${dir}/id.pub\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nForceCommand ${dir}/remote\n`,
);
children.push(spawn("/usr/sbin/sshd", ["-D", "-f", join(dir, "sshd_config")], { stdio: "ignore" }));
const opened: number[] = [];
const started = performance.now();
const sshPort = await portOf(
  createServer({ noDelay: true }, (client) => {
    opened.push(Math.round((performance.now() - started) / 1000));
    const host = connect({ port: sshdPort, host: "127.0.0.1", noDelay: true });
    for (const [from, to] of [[client, host], [host, client]] as const) {
      from.on("data", (d) => setTimeout(() => to.writable && to.write(d), 10));
      from.on("close", () => setTimeout(() => to.destroy(), 10));
      from.on("error", () => {});
    }
  }),
);

// The server. Its `ssh` is the real one, kept away from this user's own keys and settings.
mkdirSync(join(dir, "bin"));
writeFileSync(
  join(dir, "bin/ssh"),
  `#!/bin/sh\nexec "${execFileSync("sh", ["-c", "command -v ssh"]).toString().trim()}" -F none -i ${dir}/id -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$@"\n`,
  { mode: 0o755 },
);
const server = spawn(process.execPath, [join(ROOT, "server/src/index.ts")], {
  cwd: dir,
  stdio: ["ignore", "ignore", "ignore"],
  env: {
    PATH: `${dir}/bin:${process.env.PATH}`,
    HOME: dir,
    XDG_RUNTIME_DIR: dir,
    PVE_URL: `https://localhost:${pvePort}`,
    PVE_TOKEN_ID: "root@pam!bench",
    PVE_TOKEN_SECRET: "s",
    PVE_FINGERPRINT: new X509Certificate(cert).fingerprint256.replaceAll(":", ""),
    SSH_TARGET: `${userInfo().username}@127.0.0.1`,
    SSH_PORT: String(sshPort),
    APP_PASSWORD: "correct horse battery",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
    DATA_DIR: join(dir, "data"),
    HOST: "127.0.0.1",
    PORT: String(await freePort()),
  },
});
children.push(server);
await Promise.race([new Promise((r) => setTimeout(r, MINUTES * 60_000)), once(server, "exit").then(() => Promise.reject(new Error("the server ended")))]);
console.log(`${SENSORS ? "with" : "without"} lm-sensors, ${MINUTES} min: ${opened.length} connections, at ${opened.join(", ")} s`);
process.exit(0);
