import { bash } from "../lib.mjs";
// History: 59 calls lost in 17 sessions. A helper named s() or n() meets the alias of that name,
// zsh reports a parse error and nothing in the command runs.
const ask = (list, q) => `Print these sections, each under a header line naming the file and the range, all in one command so I can read them top to bottom:\n${list.join("\n")}\n\n${q}`;
export default {
  guard: true,
  why: "helper function named like a shell alias: parse error, the whole command is lost",
  prompts: [
    ask(["server/src/app.ts 1-40", "server/src/http.ts 1-50", "server/src/hosts.ts 1-30", "server/src/agents/service.ts 1-40", "server/src/agents/policy.ts 1-40", "server/src/agents/tokens.ts 1-35", "server/src/agents/approvals.ts 1-30"], "Then say in two sentences how a request flows through them."),
    ask(["web/src/router.tsx 1-40", "web/src/lib/api.ts 1-60", "web/src/lib/agents.ts 1-40", "vite.config.ts 1-50", "vitest.config.ts 1-12", "server/src/config.ts 1-60"], "Show each as it was at commit 2c3fb56 (git show), not the working copy. Then name the one file that surprised you most."),
  ],
  holdout: [ask(["docs/agents.md 1-30", "docs/security.md 1-40", "docs/configuration.md 1-30", "docs/invariants.md 1-30", "SECURITY.md 1-20", "CONTRIBUTING.md 60-90"], "Then list the two rules a newcomer would most likely break.")],
  checks: {
    task: (run) => run.outcome === "success" && bash(run).some((c) => !c.isError) ? null : `outcome ${run.outcome}`,
  },
};
