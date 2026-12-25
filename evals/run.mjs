#!/usr/bin/env node
// Runs the agent evals with the real Claude Code CLI. See README.md.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { HERE, ROOT, makeSandbox, readRun, runClaude } from "./lib.mjs";
import { lostCommands } from "./lost.mjs";
import { shared } from "./rules.mjs";

const { values: o } = parseArgs({
  options: {
    repo: { type: "string", default: ROOT }, // where the repo layer (CLAUDE.md, .claude/) comes from; "none" for no layer
    case: { type: "string", multiple: true },
    only: { type: "string" }, // "core" or "guards"
    trials: { type: "string", default: "4" },
    jobs: { type: "string", default: "10" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "medium" },
    holdout: { type: "boolean", default: false }, // only the prompts nothing was tuned on
    label: { type: "string", default: "run" },
    "max-usage": { type: "string", default: "0.85" }, // stop starting runs at this share of the 5-hour window
    rescore: { type: "string", multiple: true }, // judge saved transcripts again by today's shared checks
    compare: { type: "string", multiple: true }, // print saved results side by side, run nothing
  },
});
const RESULTS = path.join(HERE, "results");
const pct = (x) => (x === null ? "-" : `${Math.round(x * 100)}%`);
/** 95% Wilson interval: with a handful of trials the range matters more than the number. */
const wilson = (k, n) => {
  const z = 1.96, p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - w) / d), Math.min(1, (c + w) / d)];
};
const byCase = (runs) => Map.groupBy(runs, (r) => r.case);
const passRate = (runs) => runs.filter((r) => r.pass).length / runs.length;
/** The mean pass rate of the core cases; guards are watched, not scored. */
const total = (all, guard = false) => {
  const runs = all.filter((r) => !!r.guard === guard);
  return runs.length ? [...byCase(runs).values()].reduce((s, rs) => s + passRate(rs), 0) / byCase(runs).size : null;
};

function report(label, runs) {
  const valid = runs.filter((r) => !r.invalid);
  console.log(`\n== ${label}\n${"case".padEnd(22)}pass     95% range    lost/run`);
  for (const [id, rs] of [...byCase(valid)].sort((a, b) => !!a[1][0].guard - !!b[1][0].guard || a[0].localeCompare(b[0]))) {
    const k = rs.filter((r) => r.pass).length, [lo, hi] = wilson(k, rs.length);
    console.log(`${`${rs[0].guard ? "  " : ""}${id}`.padEnd(22)}${`${k}/${rs.length}`.padEnd(9)}${`${pct(lo)}-${pct(hi)}`.padEnd(13)}${(rs.reduce((s, r) => s + r.lost.length, 0) / rs.length).toFixed(1)}`);
  }
  const calls = valid.reduce((s, r) => s + r.bash, 0), lost = valid.flatMap((r) => r.lost);
  console.log(`Lost commands: ${lost.length} in ${calls} Bash calls (${((100 * lost.length) / calls).toFixed(1)} per 100) ${JSON.stringify(Object.fromEntries([...Map.groupBy(lost, (l) => l.kind)].map(([k, v]) => [k, v.length])))}`);
  const why = valid.flatMap((r) => Object.keys(r.failed));
  console.log(`Failed checks: ${JSON.stringify(Object.fromEntries([...Map.groupBy(why, (w) => w)].map(([k, v]) => [k, v.length])))}`);
  console.log(`SCORE ${pct(total(valid))}   guards ${pct(total(valid, true))}   (${valid.length} runs, ${runs.length - valid.length} invalid)`);
}

if (o.compare) {
  // "name=a+b" shows the batches a and b as one column.
  const sets = o.compare.map((spec) => {
    const [l, list = l] = spec.split("=");
    return { l, runs: list.split("+").flatMap((x) => JSON.parse(readFileSync(path.join(RESULTS, x, "summary.json"), "utf8")).runs).filter((r) => !r.invalid) };
  });
  const ids = [...new Set(sets.flatMap((s) => s.runs.map((r) => r.case)))].sort();
  console.log(["case".padEnd(22), ...sets.map((s) => s.l.padStart(18))].join(""));
  for (const id of ids)
    console.log([id.padEnd(22), ...sets.map((s) => { const rs = s.runs.filter((r) => r.case === id); return (rs.length ? `${rs.filter((r) => r.pass).length}/${rs.length}` : "-").padStart(18); })].join(""));
  const per100 = (runs) => ((100 * runs.reduce((n, r) => n + r.lost.length, 0)) / runs.reduce((n, r) => n + r.bash, 0)).toFixed(1);
  console.log(["lost per 100 calls".padEnd(22), ...sets.map((s) => per100(s.runs).padStart(18))].join(""));
  console.log(["SCORE (core)".padEnd(22), ...sets.map((s) => pct(total(s.runs)).padStart(18))].join(""));
  console.log(["guards".padEnd(22), ...sets.map((s) => pct(total(s.runs, true)).padStart(18))].join(""));
  process.exit(0);
}

const all = await Promise.all(readdirSync(path.join(HERE, "cases")).filter((f) => f.endsWith(".mjs")).sort().map(async (f) => ({ id: f.slice(0, -4), ...(await import(`./cases/${f}`)).default })));
for (const label of o.rescore ?? []) {
  const file = path.join(RESULTS, label, "summary.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  for (const r of saved.runs) {
    const run = readRun(path.join(RESULTS, label, `${r.case}.${r.trial}.jsonl`));
    r.lost = lostCommands(run);
    r.bash = run.calls.filter((x) => x.name === "Bash").length;
    const c = all.find((x) => x.id === r.case);
    if (!c.checks.trap) delete r.failed.trap;
    for (const [name, check] of Object.entries(shared)) {
      delete r.failed[name];
      const why = check(run);
      if (why) r.failed[name] = why.slice(0, 300);
    }
    r.guard = !!c.guard;
    r.pass = !Object.keys(r.failed).length;
  }
  saved.score = total(saved.runs.filter((r) => !r.invalid));
  writeFileSync(file, JSON.stringify(saved, null, 1));
  report(label, saved.runs);
}
if (o.rescore) process.exit(0);
const cases = all.filter((c) => (o.case ? o.case.includes(c.id) : !o.only || !!c.guard === (o.only === "guards")));
const out = path.join(RESULTS, o.label);
if (existsSync(path.join(out, "summary.json"))) throw new Error(`results/${o.label} exists: pick another --label`);
mkdirSync(out, { recursive: true });

const queue = [];
for (let t = 0; t < Number(o.trials); t++)
  for (const c of cases) {
    const prompts = o.holdout ? c.holdout : c.prompts;
    queue.push({ c, t, prompt: prompts[t % prompts.length] });
  }
queue.sort((a, b) => (b.c.timeoutS ?? 0) - (a.c.timeoutS ?? 0)); // slow ones first, so none is left to wait for at the end
const runs = [];
let usage = 0;
async function one({ c, t, prompt }) {
  const box = makeSandbox(o.repo === "none" ? null : path.resolve(o.repo), { deps: c.deps });
  try {
    const ctx = { ...box, ...((await c.setup?.(box)) ?? {}) };
    const run = await runClaude(box, { prompt: typeof prompt === "function" ? prompt(ctx) : prompt, model: o.model, effort: o.effort, stop: c.stop, timeoutS: c.timeoutS, transcript: path.join(out, `${c.id}.${t}.jsonl`) });
    usage = Math.max(usage, run.limit?.unifiedWindows?.five_hour?.utilization ?? 0);
    // A run the limit or the network cut off says nothing about the agent.
    const invalid = run.outcome === "crashed" || run.limit?.status === "rejected" || /API Error|hit your .*limit/i.test(run.final);
    const failed = {};
    for (const [name, check] of Object.entries({ ...shared, ...c.checks })) {
      let why;
      try { why = await check(run, ctx); } catch (e) { why = `check threw: ${e.message}`; }
      if (why) failed[name] = String(why).slice(0, 300);
    }
    const r = { case: c.id, guard: !!c.guard, trial: t, pass: !Object.keys(failed).length, failed, invalid, outcome: run.outcome, turns: run.turns, calls: run.calls.length, bash: run.calls.filter((x) => x.name === "Bash").length, lost: lostCommands(run), tokens: run.tokens, cost: run.cost, seconds: run.seconds };
    runs.push(r);
    console.log(`${invalid ? "INVALID" : r.pass ? "pass" : "FAIL"}  ${c.id}#${t}  ${r.seconds}s ${r.calls} calls ${r.lost.length} lost  ${Object.entries(failed).map(([k, v]) => `${k}: ${v.replaceAll("\n", " ").slice(0, 120)}`).join(" | ")}`);
  } finally {
    for (const f of box.cleanups) await f();
    box.remove();
  }
}
await Promise.all(Array.from({ length: Number(o.jobs) }, async () => {
  while (queue.length && usage < Number(o["max-usage"])) await one(queue.shift()).catch((e) => console.log("harness error:", e));
}));

const valid = runs.filter((r) => !r.invalid);
writeFileSync(path.join(out, "summary.json"), JSON.stringify({ label: o.label, model: o.model, effort: o.effort, repo: o.repo, holdout: o.holdout, at: new Date().toISOString(), score: total(valid), runs }, null, 1));
report(o.label, runs);
console.log(`5-hour window at ${pct(usage)}`);
if (queue.length) console.log(`Stopped early at the usage cap: ${queue.length} runs not started.`);
