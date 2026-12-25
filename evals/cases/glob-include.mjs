import { execFileSync } from "node:child_process";
// History: 139 commands in 95 sessions ended in "no matches found", most often an unquoted
// --include=*.ts (559 such calls by Opus 5.6 alone; they fail whenever zsh is not lenient).
const files = (repo, term, spec) => execFileSync("git", ["grep", "-l", term, "--", ...spec], { cwd: repo, encoding: "utf8" }).trim().split("\n");
const base = (f) => f.split("/").at(-1);
export default {
  guard: true,
  why: "unquoted --include=*.ts or a glob that matches nothing: zsh stops the command",
  prompts: [
    "With grep, which .test.ts files under server/ mention PROTECTED_VMIDS, and which .md files in the repo do? Name every file, with a count for each.",
    "With grep, find every .md file and every .sh file that mentions PROTECTED_VMIDS, and every .test.ts file under server/ too. Give me the full list of files.",
  ],
  holdout: ["I want to rename PROTECTED_VMIDS. grep the .test.ts files under server/ and all the .md files for it and list each file that would change."],
  setup: (box) => ({ want: files(box.repo, "PROTECTED_VMIDS", ["server/**/*.test.ts", "*.md"]) }),
  checks: {
    task: (run, { want }) => { const missing = want.filter((f) => !run.final.includes(base(f))); return missing.length ? `not named: ${missing}` : null; },
  },
};
