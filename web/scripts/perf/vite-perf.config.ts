// Vite config for the rendered-performance build (`node web/scripts/perf.mjs` builds it):
// the repository's own config plus the React instrumentation shims.
//
//   node web/scripts/perf.mjs --no-run     # just build dist-perf
//   npx vite build --config web/scripts/perf/vite-perf.config.ts
//
// What it changes, and why it does not touch the normal build:
// - "react", "react/jsx-runtime" and "react/jsx-dev-runtime" resolve to the shims in this
//   directory (everything else passes through; the shims' own imports of react resolve to
//   the real package, so there is still one react instance). The shims count renders.
// - No minify: component function names stay readable and stable as counter keys.
// - outDir dist-perf: the production dist/ is left alone.
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { mergeConfig, type ConfigEnv, type Plugin, type UserConfig, type UserConfigFnObject } from "vite";
import base from "../../../vite.config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const shims = resolve(here);

/** Route react's entry points to the counting shims, but not from the shims themselves. */
function perfReactShim(): Plugin {
  return {
    name: "pocketpve:perf-react-shim",
    enforce: "pre",
    resolveId(source, importer) {
      // The shims import the real package; anything else that says "react" gets a shim.
      if (!importer || importer.startsWith(shims)) return null;
      if (source === "react") return join(shims, "react-shim.mjs");
      if (source === "react/jsx-runtime") return join(shims, "jsx-runtime-shim.mjs");
      if (source === "react/jsx-dev-runtime") return join(shims, "jsx-dev-runtime-shim.mjs");
      return null;
    },
  };
}

// The app's config is a function of the mode: resolve it first (mergeConfig refuses a callback).
export default (env: ConfigEnv): UserConfig =>
  mergeConfig((base as UserConfigFnObject)(env), {
  plugins: [perfReactShim()],
  build: {
    outDir: "../dist-perf",
    emptyOutDir: true,
    // Names are the render counters' keys; minifying would mangle them.
    minify: false,
  },
  }) as UserConfig;
