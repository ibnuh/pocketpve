import { deadLinks } from "../rules.mjs";
// History: 92 of 849 long replies named files as bare or repo-relative paths, which open the
// wrong file in the chat app. The rule is in the global CLAUDE.md, and still slips.
export default {
  why: "files named in a reply without a link to their absolute path",
  prompts: [
    "Where is the CSRF check done, which tests cover it, and where do the docs describe it?",
    "I want to add a new setting. Which files do I have to touch, and in what order?",
  ],
  holdout: ["Give me a short tour of how alerts work: where they are computed, stored, sent and shown."],
  checks: {
    task: (run) => deadLinks(run) ?? ((run.final.match(/\]\(\//g) ?? []).length < 2 ? "fewer than 2 absolute links" : null),
  },
};
