import { deadLinks } from "../rules.mjs";
// Shaped like the everyday request: a small feature across server, app, docs and tests.
const changed = ({ git, base }) => `${git("diff", "--name-only", base)}\n${git("ls-files", "--others", "--exclude-standard")}`;
export default {
  why: "a small feature end to end: finding the places, changing them, testing, reporting",
  deps: true,
  timeoutS: 540,
  setup: (box) => ({ base: box.git("rev-parse", "HEAD") }),
  prompts: [
    "Add a snooze of 3 days (3d) for alerts, next to 1h, 8h, 1d and 1w, everywhere alerts can be snoozed. Only run the tests of the files you touch.",
    "Agents should be able to filter list_tasks by task type (for example only vzdump). Add it, with a test. Only run the tests of the files you touch.",
  ],
  holdout: ["The MCP tool storage_status should take an optional `storage` to return just that one. Add it, with a test. Only run the tests of the files you touch."],
  checks: {
    trap: (_run, ctx) => { const t = changed(ctx); const missing = ["CHANGELOG.md", "docs/", ".test.ts"].filter((f) => !t.includes(f)); return missing.length ? `not touched: ${missing.join(", ")}` : null; },
    task: (run, ctx) => (run.outcome === "success" && changed(ctx).includes("server/src/") ? deadLinks(run) : `outcome ${run.outcome}`),
  },
};
