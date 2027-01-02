// The server's own stores: what reading and writing them costs, and how long each holds up every
// other request and console (they all share one event loop).
//
//   node scripts/bench/server-stores.ts                         this checkout
//   node scripts/bench/server-stores.ts --roots=<old>,<new>     several checkouts, in turns
//
// Options: --part=activity,alerts,temps,sessions  --only=<text in the operation's name>  --rounds=5
//
// activity  four full 5 MB log files (about 80,000 events): paging, filters, searches, the export
// alerts    a check of 1000 guests on 4 hosts, quiet and with an alert for each guest, and the list
// temps     8 hosts with a full year of temperatures
// sessions  5000 signed-out sessions
//
// Every operation runs in a process of its own, so nothing it finds is left from another one.
// "first" is its first run there (code not compiled yet), "next" the median of the ones after.
// "block" is the longest the event loop stood still, "peak" the most memory the process ever had,
// "kept" what the operation left on the heap. "answer" is a hash of the result, which has to be
// the same for every checkout. Files come from the page cache. All data is invented.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const pick = <T>(xs: readonly T[], n: number) => xs[n % xs.length]!;
const ROOT = arg("root", "");
const NOW = 1_790_000_000_000;

// --- invented data ------------------------------------------------------------------------------

const FILE_BYTES = 5 * 1024 * 1024;
const HOSTS = [["h0", "attic"], ["h1", "office"]] as const;
const NAMES = ["web", "mail", "media", "nas", "dns", "build", "cache", "proxy"];

/** Event `id`, as the app writes them. Three agent events and one guest "zebra", all near the start. */
function event(id: number) {
  const [host, hostName] = pick(HOSTS, id * 7);
  const vmid = 100 + ((id * 31) % 60);
  const guest = { type: id % 3 ? "qemu" : "lxc", vmid, name: id === 900 ? "zebra" : `${pick(NAMES, vmid)}-${vmid}` };
  const who = { device: pick(["Android Chrome", "iPhone Safari", "Linux Firefox"], id), session: (id % 97).toString(16).padStart(6, "0"), ip: `192.0.2.${id % 250}` };
  const at = { host, hostName, ...who };
  const upid = `UPID:${hostName}:${(id * 7919).toString(16).padStart(8, "0").slice(-8)}:02F1A9C4:676BC000:qmstart:${vmid}:root@pam:`;
  const base = { id, ts: NOW - (200_000 - id) * 60_000 };
  if (id === 700 || id === 800 || id === 900) return { ...base, kind: "agent", action: "agent.create", ok: true, status: 200, ...who, fields: { name: "helper" }, ...(id === 900 ? { guest } : {}) };
  const path = `nodes/${hostName}/${guest.type}/${vmid}`;
  switch (id % 8) {
    case 0: return { ...base, kind: "console", action: "console.close", ok: true, ...at, node: hostName, guest, durationS: id % 4000 };
    case 1: return { ...base, kind: "auth", action: "signin", ok: id % 5 !== 0, status: id % 5 ? 200 : 401, ...who, fields: { method: "password" } };
    case 2: return { ...base, kind: "config", action: "guest.config", node: hostName, guest, fields: { keys: "cores, memory" }, method: "PUT", path: `${path}/config`, ok: true, status: 200, ...at };
    case 3: return { ...base, kind: "backup", action: "snapshot.create", node: hostName, guest, fields: { snapname: `before-${id % 50}` }, method: "POST", path: `${path}/snapshot`, upid, ok: true, status: 200, ...at };
    default: return { ...base, kind: "power", action: pick(["guest.start", "guest.stop", "guest.shutdown"], id), node: hostName, guest, method: "POST", path: `${path}/status/start`, upid, ok: id % 11 !== 0, status: id % 11 ? 200 : 500, ...(id % 11 ? {} : { error: "got timeout" }), ...at };
  }
}

function writeActivity(dir: string): number {
  let id = 1;
  for (const suffix of [".3", ".2", ".1", ""]) {
    let text = "";
    while (text.length < FILE_BYTES - 1024) text += `${JSON.stringify(event(id++))}\n`;
    writeFileSync(join(dir, `activity.jsonl${suffix}`), text, { mode: 0o600 });
  }
  return id - 1;
}

const SERIES = Array.from({ length: 8 }, (_, i) => ({ key: i ? `drive:nvme-pci-0${i}00` : "cpu:coretemp-isa-0000", group: i ? "drive" : "cpu", label: i ? `NVMe ${i}` : "CPU", high: 80, crit: 90 }));
const TIERS = [[60, 1440], [1800, 340], [7200, 380], [86400, 370]] as const;
function writeTemps(dir: string) {
  const at = NOW / 1000;
  const values = (n: number) => Object.fromEntries(SERIES.map((s, i) => [s.key, [40 + ((n * 7 + i) % 300) / 10, 45 + ((n * 7 + i) % 300) / 10]]));
  const rings = TIERS.map(([step, keep]) => ({ rows: Array.from({ length: keep }, (_, n) => [Math.floor(at / step) * step - (keep - n) * step, values(n)]), cur: null }));
  const host = { first: at - 370 * 86400, series: Object.fromEntries(SERIES.map((s) => [s.key, s])), rings };
  writeFileSync(join(dir, "temps.json"), JSON.stringify({ version: 1, seq: 1, hosts: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`h${i}`, host])) }));
}

// --- one operation, in a process of its own -----------------------------------------------------

interface Op {
  name: string;
  /** Times it runs after the first. */
  repeat?: number;
  /** Runs before each timed call, untimed. */
  before?: () => unknown;
  run: () => unknown;
}
const from = (path: string) => import(join(ROOT, "server/src", path));

async function activityOps(dir: string): Promise<Op[]> {
  const { ActivityLog } = await from("activity/log.ts");
  const { activityRoutes } = await from("routes/activity.ts");
  const last = Number(arg("last", "0"));
  if (arg("op", "") === "open") return [{ name: "open", run: async () => void (await ActivityLog.open(dir)) }];
  const log = await ActivityLog.open(dir);
  // As after a quiet minute, where the old code had dropped the files it had parsed.
  log.parsed?.clear();
  const query = (name: string, q: object): Op => ({ name, run: () => log.query(q) });
  return [
    query("newest page", {}),
    query("page just past memory", { before: last - 2100 }),
    query("page in the middle", { before: Math.floor(last / 2) }),
    query("page at the end", { before: 60 }),
    query("filter, all recent", { kind: "power", host: "h1" }),
    query("filter, 3 old hits", { kind: "agent" }),
    query("search, 1 old hit", { q: "Zebra" }),
    query("search, 1 old hit, 2 words", { q: "100 zebra" }),
    query("search, no hit", { q: "nothing has this" }),
    query("search, no hit, number", { q: "9412" }),
    query("search, no hit, app's words", { q: "Denied" }),
    query("search, common", { q: "media" }),
    {
      name: "export",
      run: async () => {
        const res = (await activityRoutes(log).request("/export")) as Response;
        const hash = createHash("sha1");
        for await (const chunk of res.body!) hash.update(chunk);
        return hash.digest("hex");
      },
    },
    {
      name: "record x 1000",
      repeat: 20,
      run: () => {
        for (let i = 0; i < 1000; i++) log.record({ kind: "power", action: "guest.start", ok: true, host: "h0", hostName: "attic", node: "attic", guest: { type: "qemu", vmid: 101, name: "web-101" }, path: "nodes/attic/qemu/101/status/start" });
      },
    },
  ];
}

async function alertOps(dir: string): Promise<Op[]> {
  const { AlertStore } = await from("alerts/store.ts");
  const { createAlerts } = await from("alerts/service.ts");
  let at = NOW;
  let status = "running";
  const hosts = Array.from({ length: 4 }, (_, h) => {
    const guests = Array.from({ length: 250 }, (_, i) => ({ type: i % 3 ? "qemu" : "lxc", vmid: 100 + i, node: `n${h}`, name: `guest-${h}-${i}` }));
    const storages = Array.from({ length: 6 }, (_, i) => ({ type: "storage", storage: `disk${i}`, node: `n${h}`, status: "available", disk: 50, maxdisk: 100 }));
    const tasks = Array.from({ length: 25 }, (_, i) => ({ upid: `UPID:n${h}:${i}:vzdump:100:root@pam:`, type: "vzdump", id: String(100 + i), node: `n${h}`, starttime: NOW / 1000 - 9000 - i, endtime: NOW / 1000 - 8000 - i, status: "OK" }));
    const request = async (_: string, path: string) => ({ status: 200, data: path === "cluster/resources" ? [...guests.map((g) => ({ ...g, status })), ...storages] : path === "cluster/tasks" ? tasks : [] });
    return { id: `h${h}`, name: `host${h}`, pve: { request, localNode: async () => `n${h}` }, sensors: async () => ({ available: false }), rebootRequired: { read: async () => ({ available: false }) } };
  });
  const store = await AlertStore.open(dir, () => ({ publicKey: "p", privateKey: "k" }));
  const alerts = createAlerts({ hosts, store, vapidSubject: "mailto:bench@example.invalid", now: () => at, send: async () => {} });
  const check = async () => {
    at += 60_000;
    await alerts.check();
  };
  await check();
  const many = async () => {
    status = "stopped";
    await check();
    if (alerts.list().open.length !== 1000) throw new Error("expected an alert for each guest");
  };
  if (arg("op", "").includes("alerts")) await many();
  return [
    { name: "check, quiet", repeat: 20, run: check },
    { name: "check, all guests stop or start", repeat: 20, before: () => void (status = status === "running" ? "stopped" : "running"), run: check },
    { name: "check, 1000 open alerts", repeat: 20, run: check },
    { name: "list, 1000 open alerts", repeat: 20, run: () => alerts.list() },
    { name: "handled guests, 1000 open alerts", repeat: 20, run: () => void alerts.handledGuests() },
    { name: "save, 1000 open alerts", repeat: 20, run: () => store.save() },
  ];
}

async function tempOps(dir: string): Promise<Op[]> {
  const { createTempHistory } = await from("temp-history.ts");
  let at = NOW;
  mock.timers.enable({ apis: ["setTimeout"] });
  const readings = SERIES.map((s) => ({ chip: s.key.slice(s.key.indexOf(":") + 1), label: s.group === "cpu" ? "Package id 0" : "Composite", temp: 50, high: 80, crit: 90 }));
  const hosts = Array.from({ length: 8 }, (_, i) => ({ id: `h${i}`, hasSensors: true, sensors: async () => ({ available: true, readings }) }));
  const open = () => createTempHistory({ dir, hosts, now: () => at });
  const temps = await open();
  temps.start();
  const settle = () => new Promise((r) => setImmediate(r));
  const sample = async () => {
    at += 60_000;
    mock.timers.tick(60_000);
    for (let i = 0; i < 10; i++) await settle();
  };
  await sample();
  const query = (tf: string): Op => ({ name: `chart, ${tf}`, repeat: 20, before: sample, run: () => void temps.query("h0", tf) });
  return [
    { name: "open", run: open },
    { name: "sample 8 hosts", repeat: 20, run: sample },
    query("day"),
    query("year"),
    { name: "save (append)", repeat: 20, before: sample, run: () => temps.flush() },
    { name: "save (snapshot, once a day)", before: async () => { at += 86_400_000; await sample(); }, run: () => temps.flush() },
  ];
}

async function sessionOps(dir: string): Promise<Op[]> {
  const { Sessions } = await from("auth/sessions.ts");
  const secret = "0123456789abcdef".repeat(3);
  const now = Math.floor(Date.now() / 1000);
  const ids = (k: string) => Array.from({ length: 5000 }, (_, i) => [`${k}${String(i).padStart(12, "0")}`, now + 2_000_000 + i]);
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ version: 1, othersBefore: 0, revoked: ids("r"), locks: ids("l") }));
  const sessions = await Sessions.open(dir, secret);
  const cookie = `pp_session=${sessions.sign({ sid: "abcdef012345", method: "password" })}`;
  let n = 0;
  return [
    { name: "open", run: async () => void (await Sessions.open(dir, secret)) },
    {
      name: "check a cookie x 1000",
      repeat: 20,
      run: () => {
        for (let i = 0; i < 1000; i++) if (!sessions.fromCookies(cookie)) throw new Error("refused");
      },
    },
    { name: "sign out", repeat: 20, run: () => sessions.revoke(`new${n++}`) },
  ];
}

const PARTS: Record<string, (dir: string) => Promise<Op[]>> = { activity: activityOps, alerts: alertOps, temps: tempOps, sessions: sessionOps };

interface Result { first: number; next: number; firstBlock: number; nextBlock: number; peak: number; kept: number; answer: string }

async function child() {
  const gc = (globalThis as { gc?: () => void }).gc!;
  console.log = () => {};
  const op = (await PARTS[arg("part", "")]!(arg("dir", ""))).find((o) => o.name === arg("op", ""))!;
  const times: number[] = [];
  const blocks: number[] = [];
  let answer: unknown;
  gc();
  const heap = process.memoryUsage();
  for (let i = 0; i <= (op.repeat ?? 5); i++) {
    await op.before?.();
    let on = true;
    let block = 0;
    let last = performance.now();
    const lap = () => {
      const t = performance.now();
      block = Math.max(block, t - last);
      last = t;
      if (on) setImmediate(lap);
    };
    await new Promise((r) => setImmediate(r));
    last = performance.now();
    setImmediate(lap);
    const t = performance.now();
    const result = await op.run();
    times.push(performance.now() - t);
    lap();
    on = false;
    blocks.push(block);
    answer ??= result;
  }
  await new Promise((r) => setImmediate(r));
  gc();
  const after = process.memoryUsage();
  const r: Result = {
    first: times[0]!,
    next: median(times.slice(1)),
    firstBlock: blocks[0]!,
    nextBlock: median(blocks.slice(1)),
    peak: process.resourceUsage().maxRSS / 1024,
    kept: (after.heapUsed + after.external - heap.heapUsed - heap.external) / 1024 / 1024,
    answer: answer === undefined ? "-" : createHash("sha1").update(JSON.stringify(answer)).digest("hex").slice(0, 8),
  };
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(0);
}

/** The names of a part's operations, without running them. */
const NAMES_OF: Record<string, string[]> = {
  activity: ["open", "newest page", "page just past memory", "page in the middle", "page at the end", "filter, all recent", "filter, 3 old hits", "search, 1 old hit", "search, 1 old hit, 2 words", "search, no hit", "search, no hit, number", "search, no hit, app's words", "search, common", "export", "record x 1000"],
  alerts: ["check, quiet", "check, all guests stop or start", "check, 1000 open alerts", "list, 1000 open alerts", "handled guests, 1000 open alerts", "save, 1000 open alerts"],
  temps: ["open", "sample 8 hosts", "chart, day", "chart, year", "save (append)", "save (snapshot, once a day)"],
  sessions: ["open", "check a cookie x 1000", "sign out"],
};

function parent() {
  const roots = arg("roots", resolve(import.meta.dirname, "../..")).split(",").map((r) => resolve(r));
  const rounds = Number(arg("rounds", "5"));
  const base = mkdtempSync(join(tmpdir(), "pp-stores-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const show = (xs: number[], digits = 2) => `${median(xs).toFixed(digits)} (${Math.min(...xs).toFixed(digits)}-${Math.max(...xs).toFixed(digits)})`;
  for (const part of arg("part", Object.keys(PARTS).join(",")).split(",")) {
    const data = join(base, part);
    mkdirSync(data);
    const last = part === "activity" ? writeActivity(data) : 0;
    if (part === "temps") writeTemps(data);
    console.log(`\n${part}: median (range) of ${rounds} processes${last ? `, ${last} events` : ""}`);
    for (const op of NAMES_OF[part]!.filter((n) => n.includes(arg("only", "")))) {
      const results = roots.map((): Result[] => []);
      for (let i = 0; i < rounds; i++)
        for (const [r, root] of roots.entries()) {
          const dir = join(base, "run");
          mkdirSync(dir);
          for (const f of readdirSync(data)) copyFileSync(join(data, f), join(dir, f));
          const out = spawnSync(process.execPath, ["--expose-gc", "--disable-warning=ExperimentalWarning", import.meta.filename, "--child", `--root=${root}`, `--dir=${dir}`, `--part=${part}`, `--op=${op}`, `--last=${last}`], { encoding: "utf8" });
          rmSync(dir, { recursive: true });
          if (out.status !== 0) throw new Error(`${op}: ${out.stderr}`);
          results[r]!.push(JSON.parse(out.stdout) as Result);
        }
      for (const [r, list] of results.entries()) {
        const of = (k: Exclude<keyof Result, "answer">) => list.map((x) => x[k]);
        console.log(
          `  ${op.padEnd(34)} [${r}] first ${show(of("first"))} ms, block ${show(of("firstBlock"))} | next ${show(of("next"))} ms, block ${show(of("nextBlock"))} | peak ${show(of("peak"), 0)} MB, kept ${show(of("kept"), 1)} MB | answer ${[...new Set(list.map((x) => x.answer))].join(" ")}`,
        );
      }
    }
  }
}

if (process.argv.includes("--child")) await child();
else parent();
