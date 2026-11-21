// Regenerates web/src/palettes.css from web/src/lib/palettes.ts.
//   node web/scripts/gen-palettes.ts
import { writeFileSync } from "node:fs";
import { renderPaletteCss } from "../src/lib/palettes.ts";

const out = new URL("../src/palettes.css", import.meta.url);
writeFileSync(out, renderPaletteCss());
console.log(`wrote ${out.pathname}`);
