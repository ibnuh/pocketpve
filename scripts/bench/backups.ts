// Backup coverage (GET /api/backups) on a cold read: how long it takes, and what it does to the host.
//
//   node scripts/bench/backups.ts                         this checkout
//   node scripts/bench/backups.ts --roots=<old>,<new>     several checkouts, in turns
//
// Options: --rounds=5  --only=<text in the scenario name>  --breakdown (time per kind of read)
//          --no-ssh (no SSH_TARGET: the disks are not read)
//          --silent (one node that never answers; slow: the old code waits 15 s per read)
//
// Drives createBackupCoverage through the real Proxmox client over TLS. The mock has three workers
// per node, as Proxmox does, and a relay adds the round trip. Every service time is INVENTED:
// 150 ms for a backup listing, 30 ms for a task log, 500 ms for the disk list and so on (`cost`).
// "poll" is another screen asking the same host every 100 ms during the read; "again" is the read after
// the cached one has expired, and "other age" the same facts with another number of days; "answer" is a
// hash of the results, which has to be the same for every checkout.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { connect, createServer as createTcp, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const arg = (name: string, fallback: string) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const spread = (xs: number[]) => `${median(xs).toFixed(0)} (${Math.min(...xs).toFixed(0)}-${Math.max(...xs).toFixed(0)}) ms`;

interface Spec { name: string; nodes: number; guests: number; local: number; shared: number; jobs: number; pools?: boolean; rtt: number; silent?: boolean }
const SETUPS = [
  { name: "1 node, 20 guests", nodes: 1, guests: 20, local: 1, shared: 0, jobs: 1 },
  { name: "1 node, 100 guests", nodes: 1, guests: 100, local: 2, shared: 1, jobs: 2 },
  { name: "3 nodes, 100 guests", nodes: 3, guests: 100, local: 1, shared: 1, jobs: 3 },
  { name: "3 nodes, 100 guests, a job per pool", nodes: 3, guests: 100, local: 1, shared: 1, jobs: 6, pools: true },
  { name: "10 nodes, 1000 guests", nodes: 10, guests: 1000, local: 3, shared: 1, jobs: 10 },
];
const NOW = 1_790_000_000;
const kind = (p: string) =>
  /\/content/.test(p) ? "backup lists" : /\/log\?/.test(p) ? "task logs" : /\/tasks\?/.test(p) ? "task lists" : /included/.test(p) ? "job volumes" : /\/disks\//.test(p) ? "disks" : "cluster";
const cost = (p: string, guests: number) =>
  /\/content/.test(p) ? 150 : /\/log\?/.test(p) ? 30 : /included/.test(p) ? 40 : /disks\/list/.test(p) ? 500 : /disks\/lvm/.test(p) ? 100 : /disks\/smart/.test(p) ? 200 : p === "cluster/resources" ? 10 + guests * 0.05 : 10;

const dir = mkdtempSync(join(tmpdir(), "pp-bench-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem"));
const key = readFileSync(join(dir, "key.pem"));
const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(":", "");

async function mockHost(spec: Spec) {
  const nodes = Array.from({ length: spec.nodes }, (_, i) => `pve${i + 1}`);
  const guests = Array.from({ length: spec.guests }, (_, i) => ({ type: i % 3 ? "qemu" : "lxc", vmid: 100 + i, node: nodes[i % spec.nodes]!, name: `guest-${100 + i}`, status: "running", ...(spec.pools ? { pool: `pool${i % spec.jobs}` } : {}) }));
  const pools = spec.pools ? Array.from({ length: spec.jobs }, (_, i) => `pool${i}`) : [];
  const local = Array.from({ length: spec.local }, (_, i) => `disk${i + 1}`);
  const shared = Array.from({ length: spec.shared }, (_, i) => `nas${i + 1}`);
  const answer = (p: string): unknown => {
    const [, node, , store] = p.split("/");
    if (p === "cluster/resources") return [...nodes.map((n) => ({ type: "node", node: n, status: "online" })), ...pools.map((pool) => ({ type: "pool", pool })), ...guests];
    if (p.startsWith("pools/")) return { members: guests.filter((g) => `pools/${g.pool}` === p) };
    if (p === "cluster/status") return nodes.map((name, i) => ({ type: "node", name, local: i ? 0 : 1 }));
    if (p === "storage") return [...local.map((s) => ({ storage: s, type: "dir", content: "backup", path: `/mnt/${s}` })), ...shared.map((s) => ({ storage: s, type: "nfs", content: "backup", path: `/mnt/pve/${s}` }))];
    if (p === "cluster/backup") return Array.from({ length: spec.jobs }, (_, i) => ({ id: `job${i}`, type: "vzdump", ...(spec.pools ? { pool: pools[i] } : { all: 1 }), enabled: 1 }));
    if (/\/content/.test(p))
      return guests.filter((g) => shared.includes(store!) || g.node === node).flatMap((g) => [1, 2, 3].map((d) => ({ content: "backup", volid: `${store}:backup/vzdump-${g.type}-${g.vmid}-${d}.zst`, vmid: g.vmid, ctime: NOW - d * 86_400, size: 1e9 })));
    if (/\/tasks\?/.test(p)) return Array.from({ length: 20 }, (_, i) => ({ upid: `UPID:${node}:${i}:vzdump::root@pam:`, id: "", starttime: NOW - i * 86_400, endtime: NOW - i * 86_400 + 600, status: "OK" }));
    if (/\/log\?/.test(p)) return guests.filter((g) => g.node === node).map((g, n) => ({ n, t: `INFO: Finished Backup of VM ${g.vmid} (00:00:10)` }));
    if (/disks\/list/.test(p)) return local.flatMap((_, i) => [{ devpath: `/dev/sd${i}`, serial: `S${i}`, health: "PASSED" }, { devpath: `/dev/sd${i}1`, parent: `/dev/sd${i}` }]);
    return /disks\/smart/.test(p) ? { health: "PASSED" } : { children: [] };
  };
  const workers = new Map<string, { busy: number; reads: number; queue: (() => void)[] }>();
  const spent: Record<string, { n: number; ms: number }> = {};
  let running = 0, most = 0, mostOnNode = 0;
  const bodies = new Map<string, string>();
  const server = createHttps({ key, cert }, async (req, res) => {
    const p = req.url!.replace("/api2/json/", "");
    const poll = p === "version";
    const node = /^nodes\/([^/]+)/.exec(p)?.[1] ?? nodes[0]!;
    if (spec.silent && node === nodes.at(-1)) return; // the client's timeout ends it
    const at = workers.get(node) ?? { busy: 0, reads: 0, queue: [] };
    workers.set(node, at);
    if (!poll) {
      most = Math.max(most, ++running);
      mostOnNode = Math.max(mostOnNode, ++at.reads);
    }
    if (at.busy < 3) at.busy++;
    else await new Promise<void>((r) => at.queue.push(r));
    await sleep(cost(p, spec.guests));
    const next = at.queue.shift();
    if (next) next();
    else at.busy--;
    if (!poll) {
      running--;
      at.reads--;
    }
    if (!bodies.has(p)) bodies.set(p, JSON.stringify({ data: answer(p) }));
    res.writeHead(200, { "content-type": "application/json" }).end(bodies.get(p));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  // Half the round trip each way, and one more for the TCP handshake.
  const sockets = new Set<Socket>();
  const relay = createTcp((c) => {
    const s = connect((server.address() as AddressInfo).port, "127.0.0.1");
    const opened = performance.now();
    const pipe = (from: Socket, to: Socket, handshake: number) => {
      sockets.add(from.setNoDelay());
      from.on("error", () => {});
      from.on("close", () => to.destroy());
      from.on("data", (d) => setTimeout(() => !to.destroyed && to.write(d), spec.rtt / 2 + Math.max(0, handshake - (performance.now() - opened))));
    };
    pipe(c, s, spec.rtt);
    pipe(s, c, 0);
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  return {
    url: new URL(`https://localhost:${(relay.address() as AddressInfo).port}`),
    spent,
    disks: local.map((s, i) => `/dev/sd${i}1 /mnt/${s}`).join("\n"),
    load: () => ({ most, mostOnNode }),
    close() {
      for (const s of sockets) s.destroy();
      relay.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

async function coldRead(root: string, spec: Spec, poll: boolean) {
  const { createBackupCoverage } = await import(`${root}/server/src/backup-service.ts`);
  const { createPve } = await import(`${root}/server/src/pve.ts`);
  const mock = await mockHost(spec);
  const pve = createPve({ pveUrl: mock.url, tokenId: "root@pam!bench", tokenSecret: "x", fingerprint });
  const request = pve.request;
  const timed = async (method: string, path: string, options?: object) => {
    const t = performance.now();
    try {
      return await request(method, path, options);
    } finally {
      const s = (mock.spent[kind(path)] ??= { n: 0, ms: 0 });
      s.n++;
      s.ms += performance.now() - t;
    }
  };
  const polls: number[] = [];
  let done = false;
  const poller = (async () => {
    while (poll && !done) {
      const t = performance.now();
      await request("GET", "version");
      polls.push(performance.now() - t);
      await sleep(100);
    }
  })();
  const host = { id: "h", pve: { ...pve, request: timed }, mounts: ssh ? async () => (await sleep(100 + spec.rtt * 4), mock.disks) : null };
  let now = NOW * 1000;
  const reads = () => Object.values(mock.spent).reduce((s, x) => s + x.n, 0);
  const backups = createBackupCoverage({ now: () => now });
  const time = async (options?: object) => {
    const [before, t] = [reads(), performance.now()];
    const coverage = await backups.get(host, options);
    return { ms: performance.now() - t, reads: reads() - before, coverage };
  };
  const cold = await time();
  const spent = structuredClone(mock.spent);
  done = true;
  await poller;
  const load = mock.load();
  now += 61_000;
  const again = await time();
  const other = await time({ staleDays: 7 });
  mock.close();
  return { ms: cold.ms, polls, spent, ...load, again, other, sha: createHash("sha1").update(JSON.stringify([cold, again, other].map((x) => x.coverage))).digest("hex").slice(0, 8) };
}

const roots = arg("roots", resolve(import.meta.dirname, "../..")).split(",").map((r) => resolve(r));
const silent = arg("silent", "") === "true";
const ssh = arg("no-ssh", "") !== "true";
const rounds = Number(arg("rounds", "5"));
for (const setup of SETUPS)
  for (const rtt of silent ? [5] : [5, 150]) {
    const spec: Spec = { ...setup, rtt, silent, name: `${setup.name}, ${rtt} ms link${silent ? ", 1 node silent" : ""}${ssh ? "" : ", no SSH"}` };
    if (!spec.name.includes(arg("only", "")) || (silent && spec.nodes === 1)) continue;
    const runs = roots.map(() => [] as Awaited<ReturnType<typeof coldRead>>[]);
    for (let i = 0; i < rounds; i++) for (const [r, root] of roots.entries()) runs[r]!.push(await coldRead(root, spec, true));
    for (const [r, list] of runs.entries()) {
      const last = list.at(-1)!;
      console.log(`${spec.name} [${r}]: ${spread(list.map((x) => x.ms))} | ${Object.values(last.spent).reduce((s, x) => s + x.n, 0)} reads, at most ${last.most} at once (${last.mostOnNode} on one node) | poll ${spread(list.flatMap((x) => x.polls))} | again ${spread(list.map((x) => x.again.ms))}, ${last.again.reads} reads | other age ${spread(list.map((x) => x.other.ms))}, ${last.other.reads} reads | answer ${[...new Set(list.map((x) => x.sha))].join(" ")}`);
      if (arg("breakdown", "")) for (const [k, s] of Object.entries(last.spent)) console.log(`    ${k}: ${s.n} reads, ${s.ms.toFixed(0)} ms`);
    }
  }
process.exit(0);
