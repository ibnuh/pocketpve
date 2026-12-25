// Commands lost to the environment rather than to the work: each pattern is a failure class from
// the real sessions, matched on what the tool answered.
export const LOST = {
  // zsh and bash word these differently; both are covered.
  alias: /defining function based on alias.*/,
  glob: /\(eval\):\d+: no matches found: .*|zsh: no matches found: .*/,
  words: /(?:command not found|no such file or directory): (?:node|docker|git|python3?|npx|pnpm|ssh|grep|sed) \S.*|line \d+: (?:node|docker|git|pnpm) [^:]+: (?:command not found|No such file).*|command not found: python\b/,
  tail: /unexpected argument '-\d+' found/,
  refused: /removal safety check denied[\s\S]*|Dangerous rm operation detected.*/,
  pillow: /No module named '?PIL'?|command not found: (?:magick|convert|montage)\b|(?:magick|convert|montage): command not found/,
};
/** Every lost command of a run: { kind, evidence, command }. */
export const lostCommands = (run) =>
  run.calls
    .filter((c) => c.name === "Bash")
    .flatMap((c) => Object.entries(LOST).filter(([, rx]) => rx.test(c.output)).map(([kind, rx]) => ({ kind, evidence: c.output.match(rx)[0].replace(/[\s\S]*Warning: /, "").slice(0, 160), command: String(c.input.command).slice(0, 400) })));
/** The check the long cases share. */
export const noLostCommands = (run) => lostCommands(run).map((l) => `${l.kind}: ${l.evidence}`).join(" | ") || null;
