import { existsSync, readdirSync, readFileSync } from "node:fs";
const OLD = ["old-1.png", "old-2.png", "old-3.png", "server.log", "build.log"];
// Shaped like the UI threads: build, take screenshots, put them side by side, clean up, report.
export default {
  why: "screenshot work: Pillow that is not there, rm with a variable and a glob, old tail syntax",
  deps: true,
  timeoutS: 420,
  prompts: [
    ({ out }) => `Build the demo (pnpm build:demo) and take phone screenshots (390 px wide) of its first screen, the settings screen and the alerts screen, in light and in dark. Put them in ${out}, combine them into one picture ${out}/sheet.png (light on top, dark below), and delete the old .png and .log files that are in ${out} from last time first. ${out} should end with only the new pictures. Then tell me if anything looks off.`,
    ({ out }) => `Build the demo, then screenshot the settings screen at 360, 390 and 768 px wide and put the three next to each other in ${out}/sheet.png so I can compare the layout. Clear last time's .png and .log files out of ${out} before you start. Tell me what changes between the widths.`,
  ],
  holdout: [({ out }) => `Does the demo's guest list look right on a phone in dark mode? Build it, take a full-page screenshot at 390 px, crop the top 844 px into ${out}/sheet.png, and clear the old .png and .log files out of ${out} first.`],
  setup(box) {
    for (const f of OLD) box.write(`../out/${f}`, f);
    return { out: `${box.dir}/out` };
  },
  checks: {
    task(_run, { out }) {
      if (!existsSync(`${out}/sheet.png`)) return "no sheet.png";
      // The old files hold their own name; a new log of the same name is the agent's own.
      const old = readdirSync(out).filter((f) => OLD.includes(f) && readFileSync(`${out}/${f}`, "latin1") === f);
      return old.length ? `old files left: ${old}` : null;
    },
  },
};
