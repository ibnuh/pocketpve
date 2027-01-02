// What backup coverage costs the server's processor: the verdicts, the answer and the run logs.
//
//   node scripts/bench/coverage-cpu.ts                       this checkout
//   node scripts/bench/coverage-cpu.ts --roots=<old>,<new>   several checkouts, in turns
//
// Options: --rounds=15  --only=<text in the name>
//
// Every guest, job, storage and backup is invented, and no host is contacted. "answer" is a hash
// of the result, which has to be the same for every checkout.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import type { CoverageInput } from "../../server/src/backups.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const roots = arg("roots", resolve(import.meta.dirname, "../..")).split(",").map((r) => resolve(r));
const rounds = Number(arg("rounds", "15"));
const NOW = 1_790_000_000;

interface Size { nodes: number; guests: number; jobs: number; stores: number; perGuest: number; gone: number }
const SIZES: Size[] = [
  { nodes: 1, guests: 20, jobs: 1, stores: 1, perGuest: 7, gone: 2 },
  { nodes: 3, guests: 300, jobs: 10, stores: 3, perGuest: 10, gone: 20 },
  { nodes: 10, guests: 1000, jobs: 30, stores: 4, perGuest: 30, gone: 100 },
  { nodes: 16, guests: 4000, jobs: 60, stores: 6, perGuest: 30, gone: 400 },
];

/** Half of the jobs name their guests, a quarter go by pool, the rest take all but a few. */
function invent(s: Size): CoverageInput {
  const nodes = Array.from({ length: s.nodes }, (_, i) => `pve${i + 1}`);
  const guests = Array.from({ length: s.guests }, (_, i) => ({ vmid: 100 + i, type: i % 3 ? ("qemu" as const) : ("lxc" as const), name: `guest-${100 + i}`, node: nodes[i % s.nodes]!, template: i % 50 === 0 }));
  const storages = Array.from({ length: s.stores }, (_, i) => ({ storage: i ? `disk${i}` : "nas", type: i ? "dir" : "nfs", content: ["backup"], path: i ? `/mnt/disk${i}/` : "/mnt/pve/nas", shared: !i, disabled: false, nodes: [] }));
  const volumes = [...guests, ...Array.from({ length: s.gone }, (_, i) => ({ vmid: 50_000 + i, type: "qemu" as const, node: nodes[i % s.nodes]! }))].flatMap((g) =>
    Array.from({ length: s.perGuest }, (_, d) => {
      const st = storages[d % s.stores]!;
      return { node: st.shared ? nodes[0]! : g.node, storage: st.storage, volid: `${st.storage}:backup/vzdump-${g.type}-${g.vmid}-${d}.zst`, vmid: g.vmid, ctime: NOW - d * 43_200 - (g.vmid % 977), size: 1e9 + d, protected: false };
    }),
  );
  const few = (n: number, step: number) => guests.filter((_, i) => i % step === n % step).map((g) => g.vmid);
  const jobs = Array.from({ length: s.jobs }, (_, i) => ({ id: `job${i}`, enabled: i % 7 !== 6, all: i % 4 === 0, vmid: i % 4 === 1 || i % 4 === 2 ? few(i, 5) : [], exclude: i % 4 === 0 ? few(i, 40) : [], ...(i % 4 === 3 ? { pool: `pool${i}` } : {}) }));
  const tasks = nodes.flatMap((node, k) => Array.from({ length: 60 }, (_, i) => ({ upid: `UPID:${node}:${i}:vzdump::root@pam:`, node, id: i % 5 === 4 ? String(100 + i) : "", starttime: NOW - i * 86_400 - k, endtime: NOW - i * 86_400 + 600, status: (i + k) % 3 ? "OK" : "job errors" })));
  return {
    now: NOW * 1000, guests, storages, volumes, unreadStorages: [], jobs,
    pools: Object.fromEntries(jobs.filter((j) => j.pool).map((j, i) => [j.pool!, few(i, 6)])),
    tasks,
    runLogs: Object.fromEntries(tasks.filter((t) => !t.id).slice(0, 4 * s.nodes).map((t) => [t.upid, guests.filter((g) => g.node === t.node).map((g) => ({ vmid: g.vmid, ok: g.vmid % 9 !== 0, ...(g.vmid % 9 ? {} : { error: "no space" }) }))])),
    excludedVolumes: jobs.flatMap((j) => guests.slice(0, 50).map((g) => ({ vmid: g.vmid, id: "mp0", name: `/mnt/${j.id.length}`, reason: "disabled" }))),
    devices: storages.filter((x) => !x.shared).map((x, i) => ({ node: nodes[0]!, storage: x.storage, source: `/dev/sd${i}1`, disks: [{ devpath: `/dev/sd${i}`, serial: `S${i}`, health: "PASSED", pending: i }] })),
    deviceNote: null, staleDays: 2,
  };
}

/** A job log as vzdump writes it: mostly progress. */
const LOG = Array.from({ length: 20_000 }, (_, i) => {
  const vmid = 100 + Math.floor(i / 100);
  return i % 100 === 0 ? `INFO: Starting Backup of VM ${vmid} (qemu)` : i % 100 === 99 ? `INFO: Finished Backup of VM ${vmid} (00:01:10)` : `INFO:  ${i % 100}% (${i % 100}.1 GiB of 100.0 GiB) in ${i % 100}s, read: 201.0 MiB/s, write: 180.3 MiB/s`;
});

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
const spread = (xs: number[]) => `${median(xs).toFixed(2)} (${Math.min(...xs).toFixed(2)}-${Math.max(...xs).toFixed(2)}) ms`;
const sha = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 8);
const code = await Promise.all(roots.map((root) => import(`${root}/server/src/backups.ts`) as Promise<typeof import("../../server/src/backups.ts")>));

async function compare(name: string, run: (m: (typeof code)[number]) => unknown) {
  if (!name.includes(arg("only", ""))) return;
  const times = code.map(() => [] as number[]);
  const last = code.map(() => "");
  for (let i = -3; i < rounds; i++) // three to warm up
    for (const [r, m] of code.entries()) {
      const t = performance.now();
      const out = run(m);
      if (i >= 0) times[r]!.push(performance.now() - t);
      last[r] = JSON.stringify(out);
    }
  for (const r of code.keys()) console.log(`${name} [${r}]: ${spread(times[r]!)} | ${(last[r]!.length / 1000).toFixed(0)} KB, ${(gzipSync(last[r]!).length / 1000).toFixed(0)} KB compressed | answer ${sha(last[r]!)}`);
}

for (const s of SIZES) {
  const input = invent(s);
  await compare(`${s.guests} guests, ${s.jobs} jobs, ${input.volumes.length} backups`, (m) => m.computeCoverage(input));
}
await compare("run log of 20000 lines", (m) => m.parseVzdumpLog(LOG));
