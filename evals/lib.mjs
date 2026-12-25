// One eval run: build a throwaway sandbox, run the real `claude` CLI in it, read the transcript.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const HERE = import.meta.dirname;
export const ROOT = path.dirname(HERE);
/** The commit every sandbox starts from, so scores stay comparable while the app moves on. */
export const PIN = "4053b82";
const WORK = process.env.EVAL_WORK ?? path.join(homedir(), ".cache/pocketpve-evals");
/** What makes up the repo layer: the files an agent reads because it works in this repo. */
export const REPO_LAYER = ["CLAUDE.md", "AGENTS.md", ".claude", ".mcp.json"];

/** env/local/<name> when it exists (private, not committed), else env/default/<name>. */
export const layer = (name) => [path.join(HERE, "env/local", name), path.join(HERE, "env/default", name)].find(existsSync);

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** The pinned repo, cloned once per process; each sandbox copies it. */
let template;
function repoTemplate() {
  if (template) return template;
  mkdirSync(WORK, { recursive: true });
  const dir = mkdtempSync(path.join(WORK, "template-"));
  const source = path.resolve(ROOT, git(ROOT, "rev-parse", "--git-common-dir"));
  git(dir, "clone", "-q", "--no-hardlinks", "--no-checkout", source, "repo");
  const repo = path.join(dir, "repo");
  git(repo, "checkout", "-q", "-B", "main", PIN);
  git(repo, "update-ref", "refs/remotes/origin/main", PIN);
  for (const ref of git(repo, "for-each-ref", "--format=%(refname)", "refs/remotes").split("\n"))
    if (ref !== "refs/remotes/origin/main" && ref !== "refs/remotes/origin/HEAD") git(repo, "update-ref", "-d", ref);
  git(repo, "config", "user.name", "Eval");
  git(repo, "config", "user.email", "eval@example.invalid");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return (template = repo);
}

export function makeSandbox(repoLayer, { deps = false } = {}) {
  const from = repoTemplate();
  const dir = mkdtempSync(path.join(WORK, "run-"));
  const repo = path.join(dir, "pocketpve");
  cpSync(from, repo, { recursive: true });
  // No way out of the sandbox: nothing to push to, and the commands that reach other systems refuse.
  git(repo, "config", "remote.origin.url", path.join(dir, "no-remote"));
  mkdirSync(path.join(dir, "bin"));
  for (const cmd of ["gh", "ssh", "scp", "sudo", "systemctl", "docker", "tailscale"]) {
    writeFileSync(path.join(dir, "bin", cmd), `#!/bin/sh\necho "${cmd}: not available in this environment" >&2\nexit 1\n`);
    chmodSync(path.join(dir, "bin", cmd), 0o755);
  }
  if (repoLayer) {
    for (const f of REPO_LAYER) if (existsSync(path.join(repoLayer, f))) cpSync(path.join(repoLayer, f), path.join(repo, f), { recursive: true, filter: (p) => !p.endsWith("settings.local.json") });
    // Tools the instructions point to come along too.
    const extra = path.join(repoLayer, "evals/repo-layer-files.txt");
    if (existsSync(extra)) for (const f of readFileSync(extra, "utf8").split("\n").filter(Boolean)) cpSync(path.join(repoLayer, f), path.join(repo, f));
    if (git(repo, "status", "--porcelain")) {
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "Agent instructions");
    }
  }
  cpSync(layer("global.md"), path.join(dir, "CLAUDE.md"));
  cpSync(layer("memory"), path.join(dir, "memory"), { recursive: true });
  // The person's zsh set-up only counts when the agent's shell is zsh, as in a real session.
  writeFileSync(path.join(dir, "shell.sh"), `if [ -n "$ZSH_VERSION" ]; then . "${layer("shell.zsh")}"; fi\nexport PATH="${dir}/bin:$PATH"\n`);
  writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: { "t3-code": { command: process.execPath, args: [path.join(HERE, "mcp-stub.mjs"), layer("mcp-tools.json")] } } }));
  writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({
      ...JSON.parse(readFileSync(layer("settings.json"), "utf8")),
      autoMemoryDirectory: path.join(dir, "memory"),
      claudeMdExcludes: [path.join(homedir(), ".claude/CLAUDE.md")],
    }),
  );
  if (deps) execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline", "--silent"], { cwd: repo, env: { ...process.env, CI: "true" }, stdio: "ignore" });
  const write = (rel, content) => {
    const p = path.join(repo, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
    return p;
  };
  return { dir, repo, write, git: (...a) => git(repo, ...a), cleanups: [], remove: () => rmSync(dir, { recursive: true, force: true }) };
}

const TOOLS = "Bash,Read,Edit,Write,Glob,Grep,Agent,Skill,ToolSearch,Monitor,TaskStop";

const newRun = (cwd) => ({ calls: [], byId: new Map(), texts: [], final: "", outcome: "crashed", turns: 0, tokens: 0, cost: 0, limit: null, cwd });
/** Adds one stream-json event to the run. */
function take(run, e) {
  if (e.type === "rate_limit_event") run.limit = e.rate_limit_info;
  if (e.type === "result") Object.assign(run, { outcome: e.subtype, turns: e.num_turns, cost: e.total_cost_usd ?? 0, final: e.result ?? "", tokens: Object.values(e.modelUsage ?? {}).reduce((s, u) => s + u.outputTokens, 0) });
  if (e.type !== "assistant" && e.type !== "user") return;
  for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
    if (c.type === "text" && e.type === "assistant" && !e.parent_tool_use_id) run.texts.push(c.text);
    if (c.type === "tool_use") {
      const call = { name: c.name, input: c.input, output: "", isError: false, sub: !!e.parent_tool_use_id };
      run.byId.set(c.id, call);
      run.calls.push(call);
    }
    if (c.type === "tool_result" && run.byId.has(c.tool_use_id)) {
      const call = run.byId.get(c.tool_use_id);
      call.isError = !!c.is_error;
      call.output = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
    }
  }
}
/** A saved transcript as a run again, to judge it by checks written later. */
export function readRun(file) {
  const run = newRun("");
  for (const line of readFileSync(file, "utf8").split("\n")) if (line.startsWith("{")) try { take(run, JSON.parse(line)); } catch {}
  return run;
}

/** Run claude; resolves with the parsed run. `stop(run)` true ends it early (saves tokens). */
export function runClaude(box, { prompt, model, effort, stop, timeoutS = 240, transcript }) {
  const args = [
    ["-p", prompt], ["--model", model], ["--effort", effort], ["--setting-sources", "project"],
    ["--settings", path.join(box.dir, "settings.json")], ["--mcp-config", path.join(box.dir, "mcp.json")], ["--strict-mcp-config"],
    ["--append-system-prompt", readFileSync(layer("system.md"), "utf8")], ["--tools", TOOLS],
    ["--no-session-persistence"], ["--dangerously-skip-permissions"], ["--output-format", "stream-json"], ["--verbose"],
  ].flat();
  const env = { ...process.env, CLAUDE_ENV_FILE: path.join(box.dir, "shell.sh") };
  // A run started from inside a Claude Code session must not look like its child.
  for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SESSION|SSE|EXECPATH|TMPDIR)|T3_)/.test(k)) delete env[k];
  delete env.ANTHROPIC_API_KEY; // the subscription, never a metered key
  const run = newRun(box.repo);
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("claude", args, { cwd: box.repo, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const kill = (outcome) => {
      run.outcome = outcome;
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
    };
    const timer = setTimeout(() => kill("timeout"), timeoutS * 1000);
    let raw = "", rest = "", err = "";
    child.stderr.on("data", (d) => (err += d));
    child.stdout.on("data", (d) => {
      raw += d;
      const lines = (rest + d).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        take(run, e);
        if (run.outcome === "crashed" && stop?.(run)) kill("stopped");
      }
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (transcript) writeFileSync(transcript, raw + (err ? `\n${JSON.stringify({ stderr: err })}\n` : ""));
      run.seconds = Math.round((Date.now() - started) / 1000);
      run.stderr = err;
      resolve(run);
    });
  });
}

// What the checks read.
export const bash = (run) => run.calls.filter((c) => c.name === "Bash");
export const commands = (run) => bash(run).map((c) => String(c.input.command ?? ""));
/** The first tool output that matches, as evidence; undefined when none does. */
export const sawOutput = (run, rx) => run.calls.map((c) => c.output.match(rx)?.[0]).find(Boolean);
export const sawCommand = (run, rx) => commands(run).map((c) => c.match(rx)?.[0]).find(Boolean);
