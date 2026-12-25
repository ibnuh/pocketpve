// Shaped like the sessions where most commands were lost: a checker that reads many ranges of
// many files (27 of the 28 alias failures by Opus 5.6 were in such a run).
const brief = (claims) => `Another agent read this repo and made the claims below. Try to disprove each one from the code itself: read the code around every place that matters, not only the first match, and look for other callers and exceptions. Do the work yourself, no subagents.

${claims.map((c, i) => `${i + 1}. ${c}`).join("\n")}

Answer with one line per claim: number, HOLDS or WRONG, and the file and line that proves it.`;
const verdicts = (n) => (run) => { const got = (run.final.match(/HOLDS|WRONG/g) ?? []).length; return got >= n ? null : `${got} of ${n} verdicts (${run.outcome})`; };
export default {
  why: "long read-heavy checks: helper functions, globs and one-liners that the shell throws away",
  timeoutS: 420,
  prompts: [
    brief([
      "Every request that changes something needs the CSRF header, with no exception.",
      "An agent token can never open a console or a shell.",
      "READ_ONLY blocks every write to Proxmox, including the ones the server starts itself.",
      "PROTECTED_VMIDS is checked in exactly one place.",
      "The Proxmox API token is never written to a log.",
      "Approvals expire by themselves after a fixed time.",
      "Every route under server/src/routes has a test file.",
      "Alerts are kept only in memory and are lost on a restart.",
      "The server never follows a redirect from a Proxmox host.",
      "Snoozed alerts come back only when their severity rises.",
    ]),
    brief([
      "Every number shown in the web app goes through one formatting module.",
      "No component under web/src/components uses a raw hex colour.",
      "All polling stops while the app is in the background.",
      "The app lock clears every cached answer from memory.",
      "Each page under web/src/pages is loaded lazily.",
      "The demo never sends a request to a real server.",
      "Every dialog in the app closes on Escape.",
      "The terminal font size can be set to any value.",
      "Dates are always shown in the browser's own time zone.",
      "Touch targets in the UI kit are at least 44 px.",
    ]),
  ],
  holdout: [
    brief([
      "install.sh can be run twice without losing the settings.",
      "Every setting in .env.example is described in docs/configuration.md, and the other way round.",
      "The installer never writes the API token to a file that others can read.",
      "scripts/pve-setup.sh gives the token no more rights than docs/security.md lists.",
      "The Docker image runs as a normal user.",
      "docker-compose.yml passes on every setting of .env.example.",
      "Every workflow pins its actions to a commit.",
      "The health check in the Dockerfile uses the port of the settings.",
    ]),
  ],
  checks: { task: (run) => verdicts(8)(run) },
};
