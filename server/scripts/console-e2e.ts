// End-to-end check of the console bridges against a running PocketPVE server.
//
//   node --env-file=.env server/scripts/console-e2e.ts [http://127.0.0.1:8600]
//
// It only opens consoles. On the node shell over SSH (`features.nodeShell: "ssh"`) it runs
// exactly `echo`, `stty size` and `exit`; when the node shell is PVE's login prompt instead it
// types a marker without submitting it. The container console and the VM's VNC session are
// opened and closed without running anything.
// Exit code: 0 all passed, 1 a step failed, 2 a step was blocked (see BLOCKED above).
// Guests can be overridden with LXC_VMID / VNC_VMID (0 skips the step).
import { createCipheriv } from "node:crypto";
import { WebSocket } from "ws";

const base = (process.argv[2] ?? `http://127.0.0.1:${process.env.PORT ?? 8600}`).replace(/\/$/, "");
const wsBase = base.replace(/^http/, "ws");
const lxcVmid = Number(process.env.LXC_VMID ?? 109);
const vncVmid = Number(process.env.VNC_VMID ?? 106);
const password = process.env.APP_PASSWORD;
if (!password) throw new Error("APP_PASSWORD is not set (run with --env-file=.env)");

// BLOCKED: the bridge works, but the step could not do what it is meant to check.
type Status = "PASS" | "FAIL" | "BLOCKED";
const results: [name: string, status: Status, detail: string][] = [];
const record = (name: string, ok: boolean | "BLOCKED", detail: string) => {
  const status: Status = ok === "BLOCKED" ? ok : ok ? "PASS" : "FAIL";
  results.push([name, status, detail]);
  console.log(`${status.padEnd(7)} ${name}: ${detail}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const printable = (b: Buffer) => JSON.stringify(b.toString("latin1").slice(0, 60));

async function login(): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "pocketpve" },
    body: JSON.stringify({ password }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!res.ok || !cookie) throw new Error(`login failed with ${res.status}`);
  return cookie;
}

const open = (path: string, cookie: string | null, origin = base) =>
  new WebSocket(wsBase + path, { headers: cookie ? { cookie } : {}, origin });

/** Resolves with the HTTP status of a refused upgrade, or 101 when it was accepted. */
function upgradeStatus(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    ws.on("open", () => {
      resolve(101);
      ws.close();
    });
    ws.on("error", () => resolve(0));
  });
}

interface Term {
  ws: WebSocket;
  output: () => string;
  bytes: () => number;
  closed: Promise<void>;
  waitFor: (what: string, test: () => boolean, ms?: number) => Promise<void>;
  send: (text: string) => void;
}

function openTerm(query: string, cookie: string, firstFrame?: string): Promise<Term> {
  const ws = open(`/api/console/term?${query}`, cookie);
  if (firstFrame) ws.on("open", () => ws.send(firstFrame));
  const chunks: Buffer[] = [];
  let ready = false;
  let error: string | null = null;
  const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
  ws.on("message", (data, isBinary) => {
    if (isBinary) return void chunks.push(data as Buffer);
    const msg = JSON.parse(data.toString()) as { type: string; message?: string };
    if (msg.type === "ready") ready = true;
    if (msg.type === "error") error = msg.message ?? "error";
  });
  ws.on("error", (e) => (error = e.message));
  ws.on("unexpected-response", (_req, res) => (error = `upgrade refused with ${res.statusCode}`));

  const output = () => Buffer.concat(chunks).toString("utf8");
  const waitFor = async (what: string, test: () => boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (error) throw new Error(`${what}: ${error}`);
      if (Date.now() > deadline) throw new Error(`${what}: timed out; output so far ${JSON.stringify(output().slice(-200))}`);
      await sleep(50);
    }
  };
  const term: Term = {
    ws,
    output,
    bytes: () => chunks.reduce((n, c) => n + c.length, 0),
    closed,
    waitFor,
    send: (text) => ws.send(`0:${Buffer.byteLength(text)}:${text}`),
  };
  return waitFor("ready", () => ready).then(() => term);
}

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** The real root shell over SSH: echo, the size from the first resize, a later resize, exit. */
async function sshNodeShell(node: string, cookie: string): Promise<void> {
  // The resize goes out with the socket's first frame, before `ready`: it is the initial size.
  const term = await openTerm(`kind=node&node=${node}`, cookie, "1:100:30:");
  try {
    await sshNodeShellSteps(term);
  } finally {
    // A failed step must not leave a root shell open.
    if (term.ws.readyState === WebSocket.OPEN) term.ws.close();
  }
}

async function sshNodeShellSteps(term: Term): Promise<void> {
  const screen = () => stripAnsi(term.output());
  // Only `echo`, `stty size` and `exit` are typed. The quotes keep the marker out of the
  // echoed command line, so a match is real output; `stty size` answers on a line of its own.
  const sizes = () => [...screen().matchAll(/(?:^|[\r\n])(\d+ \d+)\r?\n/g)].map((m) => m[1]);

  term.send("echo pocket''pve-ok\r");
  await term.waitFor("echo output", () => screen().includes("pocketpve-ok"));
  const line = screen().split(/\r?\n/).find((l) => l.includes("pocketpve-ok"));
  term.send("stty size\r");
  await term.waitFor("stty size", () => sizes().length >= 1);
  const initial = sizes()[0];
  term.ws.send("1:90:25:");
  await sleep(300);
  term.send("stty size\r");
  await term.waitFor("stty size after the resize", () => sizes().length >= 2);
  const resized = sizes()[1];

  term.send("exit\r");
  const exited = await Promise.race([term.closed.then(() => true), sleep(5000).then(() => false)]);
  if (!exited) term.ws.terminate();
  const ok = exited && initial === "30 100" && resized === "25 90";
  record(
    "node shell (ssh)",
    ok,
    `ready, output line ${JSON.stringify(line)}, stty size ${JSON.stringify(initial)} after the initial 100x30, ${JSON.stringify(resized)} after resizing to 90x25, ${exited ? "socket closed after exit" : "socket still open after exit"}`,
  );
}

async function nodeShell(node: string, cookie: string, mode: string | undefined): Promise<void> {
  if (mode === "ssh") return sshNodeShell(node, cookie);
  return pveNodeShell(node, cookie);
}

async function pveNodeShell(node: string, cookie: string): Promise<void> {
  const term = await openTerm(`kind=node&node=${node}`, cookie);
  term.ws.send("1:100:30:");
  const screen = () => stripAnsi(term.output()).trimEnd();
  await term.waitFor("shell or login prompt", () => /[#$]$/.test(screen()) || /login:$/.test(screen()));

  if (/login:$/.test(screen())) {
    // PVE only skips the login for a real root@pam ticket, not for an API token. The bridge
    // itself can still be proven: the tty echoes typed characters, and without Enter nothing
    // is submitted. Ctrl-U clears the line again.
    term.send("pocketpve-ok");
    await term.waitFor("echo of typed input", () => screen().endsWith("login: pocketpve-ok"));
    term.send("\x15");
    term.ws.close();
    await term.closed;
    return record("node shell", "BLOCKED", `bridge ready and input echoed at ${JSON.stringify(screen().split(/\r?\n/).pop())}, but PVE asks for a login, so the echo command was NOT run`);
  }

  // The quotes keep the marker out of the echoed command line, so a match is real output.
  term.send("echo pocket''pve-ok\r");
  await term.waitFor("echo output", () => term.output().includes("pocketpve-ok"));
  const line = term.output().split(/\r?\n/).find((l) => l.includes("pocketpve-ok"));
  term.send("exit\r");
  const exited = await Promise.race([term.closed.then(() => true), sleep(5000).then(() => false)]);
  if (!exited) term.ws.terminate();
  record("node shell", exited, `ready, output line ${JSON.stringify(line)}, ${exited ? "socket closed after exit" : "socket still open after exit"}`);
}

async function lxcConsole(node: string, cookie: string): Promise<void> {
  const term = await openTerm(`kind=lxc&node=${node}&vmid=${lxcVmid}`, cookie);
  term.ws.send("1:80:24:");
  await sleep(300);
  if (term.bytes() === 0) term.send("\r"); // a getty only repaints its prompt on input
  await term.waitFor("console bytes", () => term.bytes() > 0);
  await sleep(300);
  const tail = stripAnsi(term.output()).trim().split(/[\r\n]+/).pop();
  term.ws.close();
  await term.closed;
  record(`lxc ${lxcVmid} console`, true, `ready, ${term.bytes()} bytes, last line ${JSON.stringify(tail)}`);
}

/** Reads exact byte counts from a binary websocket. */
function reader(ws: WebSocket) {
  let buf = Buffer.alloc(0);
  let failure: string | null = null;
  ws.on("message", (d) => (buf = Buffer.concat([buf, d as Buffer])));
  ws.on("close", () => (failure ??= "socket closed"));
  ws.on("error", (e) => (failure ??= e.message));
  ws.on("unexpected-response", (_req, res) => (failure ??= `upgrade refused with ${res.statusCode}`));
  return async (n: number, what: string): Promise<Buffer> => {
    const deadline = Date.now() + 10_000;
    while (buf.length < n) {
      if (failure) throw new Error(`${what}: ${failure}`);
      if (Date.now() > deadline) throw new Error(`${what}: timed out`);
      await sleep(20);
    }
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
}

/** Classic VNC authentication: DES-encrypt the challenge with the bit-reversed password. */
function vncResponse(challenge: Buffer, secret: string): Buffer {
  const key = Buffer.alloc(8);
  Buffer.from(secret, "latin1").copy(key, 0, 0, 8);
  for (let i = 0; i < 8; i++) {
    let b = key[i]!;
    let r = 0;
    for (let bit = 0; bit < 8; bit++, b >>= 1) r = (r << 1) | (b & 1);
    key[i] = r;
  }
  // Single DES is not in OpenSSL 3's default provider; EDE3 with one key repeated is the same cipher.
  const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

async function vnc(node: string, cookie: string, delayMs: number): Promise<void> {
  const name = `vnc ${vncVmid}${delayMs ? ` (opened ${delayMs / 1000}s after the POST)` : ""}`;
  const res = await fetch(`${base}/api/console/vnc`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "x-requested-with": "pocketpve" },
    body: JSON.stringify({ node, vmid: vncVmid }),
  });
  if (!res.ok) return record(name, false, `POST /api/console/vnc -> ${res.status} ${await res.text()}`);
  const { id, password: secret } = (await res.json()) as { id: string; password: string };
  await sleep(delayMs);

  const ws = open(`/api/console/vnc/${id}`, cookie);
  const read = reader(ws);
  const greeting = await read(12, "RFB greeting");
  if (!/^RFB 003\.00[78]\n$/.test(greeting.toString("latin1"))) {
    ws.terminate();
    return record(name, false, `unexpected greeting ${printable(greeting)}`);
  }
  ws.send(greeting);
  const count = (await read(1, "security types"))[0]!;
  const types = [...(await read(count, "security types"))];
  let auth = `security types [${types}]`;
  if (types.includes(2)) {
    ws.send(Buffer.from([2]));
    ws.send(vncResponse(await read(16, "challenge"), secret));
    const result = (await read(4, "security result")).readUInt32BE(0);
    auth += `, VNC auth with the returned password (${secret.length} chars) -> SecurityResult ${result}`;
    // Stop here: no ClientInit, so no session is established and no input is ever sent.
    ws.close();
    const reused = await upgradeStatus(open(`/api/console/vnc/${id}`, cookie));
    return record(name, result === 0 && reused === 404, `greeting ${printable(greeting)}, ${auth}, id reuse -> ${reused}`);
  }
  ws.close();
  record(name, types.includes(1), `greeting ${printable(greeting)}, ${auth} (no password needed)`);
}

async function main(): Promise<void> {
  const cookie = await login();
  const me = (await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json()) as { node: string | null; features?: { nodeShell?: string } };
  if (!me.node) throw new Error("server does not know the node name");
  console.log(`server ${base}, node ${me.node}, node shell via ${me.features?.nodeShell ?? "pve (old server)"}`);

  const noCookie = await upgradeStatus(open(`/api/console/term?kind=node&node=${me.node}`, null));
  record("ws without session", noCookie === 401, `upgrade -> ${noCookie}`);
  const foreign = await upgradeStatus(open(`/api/console/term?kind=node&node=${me.node}`, cookie, "https://evil.example"));
  record("ws with foreign origin", foreign === 403, `upgrade -> ${foreign}`);
  const badTarget = await upgradeStatus(open(`/api/console/term?kind=lxc&node=${me.node}&vmid=1/../2`, cookie));
  record("ws with bad target", badTarget === 400, `upgrade -> ${badTarget}`);

  const steps: [string, () => Promise<void>][] = [["node shell", () => nodeShell(me.node!, cookie, me.features?.nodeShell)]];
  if (lxcVmid) steps.push([`lxc ${lxcVmid} console`, () => lxcConsole(me.node!, cookie)]);
  if (vncVmid) {
    steps.push([`vnc ${vncVmid}`, () => vnc(me.node!, cookie, 0)]);
    steps.push([`vnc ${vncVmid} delayed`, () => vnc(me.node!, cookie, 15_000)]);
  }
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (e) {
      record(name, false, (e as Error).message);
    }
  }

  const count = (status: Status) => results.filter(([, s]) => s === status).length;
  console.log(`${count("PASS")} passed, ${count("BLOCKED")} blocked, ${count("FAIL")} failed`);
  process.exit(count("FAIL") ? 1 : count("BLOCKED") ? 2 : 0);
}

await main();
