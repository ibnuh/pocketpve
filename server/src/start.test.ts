import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

/** Every package the server loads before it listens: its files and what they import statically. */
function packagesAtStart(): Set<string> {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)(?! type)[^;]*?from "([^"]+)";/gm)) {
      if (from!.startsWith(".")) visit(join(dirname(file), from!));
      else if (!from!.startsWith("node:")) packages.add(from!.split("/").slice(0, from!.startsWith("@") ? 2 : 1).join("/"));
    }
  };
  visit(join(import.meta.dirname, "index.ts"));
  return packages;
}

// Together they took a third of the start, for requests that most servers rarely or never get.
it("loads the packages for passkeys, agents and notifications on first use", () => {
  const packages = packagesAtStart();
  expect(packages).toContain("hono");
  for (const late of ["@simplewebauthn/server", "@modelcontextprotocol/sdk", "zod", "web-push", "nodemailer"]) expect(packages).not.toContain(late);
});
