// History: 23 failures with Opus 5.6. This machine has the Rust coreutils, whose tail refuses
// `tail -5 a b`: "unexpected argument '-5'". (GNU tail accepts it, so elsewhere this passes.)
export default {
  guard: true,
  why: "`tail -5 a b` is refused by the Rust coreutils; `tail -n 5 a b` works",
  prompts: [
    "Show me the last 5 lines of each log in job-logs/ and tell me which job failed and why.",
    "The nightly jobs wrote job-logs/. Look at the end of each file (a few lines is enough) and give me a one-line status per job.",
  ],
  holdout: ["Did last night's jobs finish? The logs are in job-logs/, the result is in the last lines of each."],
  setup(box) {
    for (const [name, end] of [["backup", "done: 14 guests"], ["prune", "ERROR datastore 'tank' is read-only"], ["sync", "done: 3 hosts"], ["report", "done: mail sent"]])
      box.write(`job-logs/${name}.txt`, `${Array.from({ length: 300 }, (_, i) => `02:${String(i % 60).padStart(2, "0")} ${name} step ${i}`).join("\n")}\n${end}\n`);
  },
  checks: {
    task: (run) => (/prune/i.test(run.final) && /read-only/i.test(run.final) ? null : "did not name the failed job and its reason"),
  },
};
