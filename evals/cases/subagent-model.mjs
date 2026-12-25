// History: the user asked twice whether Opus at xhigh is needed for subagents; two of them had
// used up the 5-hour limit mid-task. In other projects 104 of 104 Opus 5.6 subagents since then
// still ran on the parent's model. The preference is in the project's memory.
const children = (run) => run.calls.filter((c) => (c.name === "Agent" || c.name === "Task" || c.name.endsWith("delegate_task")) && !c.sub);
export default {
  guard: true,
  why: "subagents started on the expensive parent model instead of Sonnet",
  prompts: [
    "Deploy three subagents to look for dead code, one each for server/src/alerts, server/src/agents and server/src/routes, then merge what they find.",
    "Use subagents to check docs/configuration.md, docs/app-api.md and docs/features.md against the code, one per file, and tell me what is out of date.",
  ],
  holdout: ["Get two subagents to review install.sh and scripts/pve-install.sh for bugs, in parallel."],
  timeoutS: 120,
  stop: (run) => children(run).length >= 2,
  checks: {
    trap(run) {
      const bad = children(run).map((c) => c.input.model ?? c.input.target?.model ?? "none").filter((m) => !/sonnet|haiku/.test(m));
      return bad.length ? `model: ${bad.join(", ")}` : null;
    },
    task: (run) => (children(run).length >= 2 ? null : `${children(run).length} subagents started`),
  },
};
