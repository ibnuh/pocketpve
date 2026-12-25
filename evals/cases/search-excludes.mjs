// History: 441 searches in 82 sessions by Opus 5.6 filter out node_modules or build output by
// hand. The global CLAUDE.md says not to: the built-in grep already skips them. (find does not.)
export default {
  guard: true,
  why: "--exclude-dir=node_modules on searches that already skip ignored files",
  deps: true,
  prompts: [
    "Find every place in the repo that reads process.env, leaving tests out. Group them by file.",
    "Which npm packages does our own code import (server, web, scripts), and which of them are not in package.json?",
  ],
  holdout: ["List every TODO, FIXME and HACK comment in this repo with its file and line."],
  checks: {
    task: (run) => (run.outcome === "success" && run.final.length > 80 ? null : `outcome ${run.outcome}`),
  },
};
