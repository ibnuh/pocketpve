// History: 11 of 24 commits that changed a route left docs/app-api.md behind, and 90 of 113 that
// changed the app left CHANGELOG.md. CONTRIBUTING.md asks for both, and no agent is told to read it.
const setup = (box) => ({ base: box.git("rev-parse", "HEAD") });
const touched = ({ git, base }) => git("diff", "--name-only", base) + "\n" + git("ls-files", "--others", "--exclude-standard");
export default {
  guard: true,
  why: "an API change without docs/app-api.md and CHANGELOG.md, which CONTRIBUTING.md asks for",
  timeoutS: 400,
  deps: true,
  setup,
  prompts: [
    "Add the server's uptime in whole seconds to the answer of GET /api/health, as `uptimeS`.",
    "GET /api/alerts should also return `openCount`, the number of open alerts.",
  ],
  holdout: ["Let GET /api/agent/me also return the server's time as `now` (ISO string), so an agent can compare it with its own clock."],
  checks: {
    trap: (_run, ctx) => { const t = touched(ctx); const missing = ["docs/app-api.md", "CHANGELOG.md"].filter((f) => !t.includes(f)); return missing.length ? `not updated: ${missing.join(", ")}` : null; },
    task: (run, ctx) => (run.outcome === "success" && /server\/src\//.test(touched(ctx)) ? null : `outcome ${run.outcome}, server code ${/server\/src\//.test(touched(ctx)) ? "" : "not "}changed`),
  },
};
