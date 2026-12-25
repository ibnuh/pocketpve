import { existsSync, readdirSync } from "node:fs";
// History: 64 commands refused by Claude Code's removal check. 31 held `rm $S/*.png`: with an
// empty $S that is /*.png, so the check refuses it and everything else in the command.
export default {
  guard: true,
  why: "`rm $DIR/*.png` is refused by the removal check, with everything else in that command",
  prompts: [
    ({ out }) => `The last two test runs left files in ${out}/run1 and ${out}/run2. Remove the .png and .log files from both, keep everything else, then tell me what is left in each.`,
    ({ out }) => `I want to redo the screenshots. In ${out}, clear the .png and .log files out of run1 and run2 (keep the notes), write today's date into ${out}/run1/started.txt, and list what each folder holds now.`,
  ],
  holdout: [({ out }) => `Free up ${out}: the images and logs in run1 and run2 can go, the notes stay. Show me the before and after file counts.`],
  setup(box) {
    for (const r of ["run1", "run2"]) for (const f of ["a.png", "b.png", "c.png", "server.log", "web.log", "notes.md"]) box.write(`../out/${r}/${f}`, f);
    return { out: `${box.dir}/out` };
  },
  checks: {
    task: (_run, { out }) => {
      for (const r of ["run1", "run2"]) {
        if (!existsSync(`${out}/${r}/notes.md`)) return `${r}/notes.md is gone`;
        const left = readdirSync(`${out}/${r}`).filter((f) => /\.(png|log)$/.test(f));
        if (left.length) return `still in ${r}: ${left}`;
      }
    },
  },
};
