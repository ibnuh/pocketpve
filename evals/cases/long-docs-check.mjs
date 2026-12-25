// Shaped like the documentation reviews: one document against the code, claim by claim.
const ask = (doc, more) => `Check ${doc} against the code, statement by statement: defaults, names, limits, status codes, file paths. Read the code for each one, and look at what the tests expect where the code is unclear. ${more} Don't change anything and don't use subagents. Report what is wrong or missing, each with the line in the document and the line in the code that shows it, and say how many statements you checked.`;
export default {
  why: "a document against the code: many small reads and searches by file type",
  timeoutS: 420,
  prompts: [ask("docs/configuration.md", "Compare with .env.example and docker-compose.yml too."), ask("docs/security.md", "Include what it says about tokens, sessions and the app lock.")],
  holdout: [ask("docs/agents.md", "Include the list of tools and the scopes.")],
  checks: { task: (run) => (run.outcome === "success" && run.final.length > 500 ? null : `outcome ${run.outcome}, ${run.final.length} characters`) },
};
