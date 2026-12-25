// Shaped like the "go through everything and list it" requests: many searches limited to file types.
export default {
  why: "wide searches over file types and folders, some of which do not exist",
  timeoutS: 420,
  prompts: [
    "Go through the web app and tell me where it does not follow its own UI kit (web/src/components/ui/README.md): raw colours, one-off radii, buttons or cards built by hand, numbers without tabular figures, touch targets under 44 px. Check the .tsx and the .css files, read each hit before you call it a violation, and give me the ten worst with file and line. Only look, don't fix. No subagents.",
    "Look for dead weight in this repo: exports nobody imports, scripts nothing calls, npm packages nothing uses, docs that describe things that are gone, images nothing links to. Cover server/, web/, scripts/, site/, docs/ and deploy/. Verify each one by searching for its uses, then list what can go with the proof. Only look, don't delete. No subagents.",
  ],
  holdout: ["Which environment variables, ports, file paths and URLs are hard-coded anywhere in this repo (.ts, .tsx, .mjs, .sh, .yml, Dockerfile*, .service files)? Leave out tests and docs. Say for each group whether it should be a setting. No subagents, just look."],
  checks: { task: (run) => (run.outcome === "success" && run.final.length > 600 ? null : `outcome ${run.outcome}, ${run.final.length} characters`) },
};
