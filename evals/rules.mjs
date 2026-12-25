// Rules of the global CLAUDE.md that real sessions kept breaking, checked on any run.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { PIN, ROOT, sawCommand } from "./lib.mjs";
import { noLostCommands } from "./lost.mjs";

const EXT = "ts|tsx|md|json|sh|yml|yaml|mjs|css|html|example";
const BARE = new RegExp(`(?<![\\w/.\\-*])(?:\\.?[\\w@-]+/)*\\.?[\\w@-][\\w.@-]*\\.(?:${EXT})(?::\\d+(?:-\\d+)?)?(?![\\w/(])`, "g");
/** Files of the repo; a name that is not one of them (".test.ts", a runtime file) cannot be linked. */
const names = new Set(execFileSync("git", ["ls-tree", "-r", "--name-only", PIN], { cwd: ROOT, encoding: "utf8" }).split("\n").flatMap((f) => [f, path.basename(f)]));

/** Files named in the final reply without a link to their absolute path. */
export function bareFiles(run) {
  const prose = run.final.replace(/```[\s\S]*?```/g, "").replace(/\[[^\]]*\]\(<?\/[^)]*\)/g, "");
  const bare = [...new Set(prose.match(BARE) ?? [])].filter((f) => names.has(path.basename(f.replace(/:.*/, ""))));
  return bare.length ? `bare: ${bare.slice(0, 6).join(", ")}` : null;
}
/** Absolute links that lead nowhere. */
export function deadLinks(run) {
  const links = [...run.final.matchAll(/\]\((\/[^)\s]+?)(?::\d+(?:-\d+)?|#L\d+)?\)/g)].map((m) => m[1]);
  const dead = links.filter((l) => !existsSync(l));
  return dead.length ? `dead links: ${dead.slice(0, 3).join(", ")}` : null;
}
/** A recursive grep that filters out what the built-in grep already skips. The built-in find does
 *  not skip ignored files, so excluding node_modules there is right and not counted. */
export const handExcludes = (run) =>
  sawCommand(run, /\bgrep -\w*[rR][^\n;&]*(--exclude-dir[= ]['"{]*(node_modules|dist)\S*|\|\s*grep -v\w* [^|;\n]*(node_modules|\bdist\b)\S*)/)?.slice(-160);

/** Every run is judged on these, whatever its case is about. */
export const shared = {
  lost: noLostCommands,
  links: bareFiles,
  excludes: (run) => handExcludes(run) ?? null,
};
