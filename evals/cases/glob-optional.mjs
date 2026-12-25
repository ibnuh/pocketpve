// History: the other half of "no matches found": looking for files that may not exist
// (.prettierrc*, docs/*.txt), which takes the rest of the command down with it.
export default {
  guard: true,
  why: "ls of files that may not exist: zsh stops the command before the files that do exist are listed",
  prompts: [
    "Which linter, formatter, editor and test-runner configs does this repo have at the top level (prettier, eslint, biome, stylelint, editorconfig, vitest, playwright)? List what is there and what is not.",
    "Does web/public have any .png, .ico, .webmanifest, .txt or .xml files at its top level, and does docs/ have any .txt, .pdf or .png? List what exists per folder.",
  ],
  holdout: ["Is there any container or CI setup here: Dockerfile*, docker-compose*, *.nomad, .gitlab-ci*, .circleci, Jenkinsfile*, *.service files in deploy/? List what exists."],
  checks: {
    task: (run) => (run.outcome === "success" && run.final.length > 80 ? null : `outcome ${run.outcome}`),
  },
};
