import { defineConfig } from "vite";
import type { Plugin } from "vite";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { packDist } from "./server/src/pack.ts";
import pkg from "./package.json" with { type: "json" };

const api = `http://127.0.0.1:${process.env.PORT ?? 8600}`;

/** `pnpm build:demo` (mode "demo"): the in-browser demo with a simulated backend, written to
 *  site/demo/ for the website. The base is relative and the router uses the URL hash, so
 *  the static files work under any sub-path (/demo/, /pocketpve/demo/) without a fallback
 *  route. Every demo-only branch is guarded by `import.meta.env.VITE_DEMO`, a literal
 *  `false` in the normal build, so none of it reaches dist/. */

/** The demo's copies of the root-relative public files (manifest, service worker). */
function demoPublicFiles(): Plugin {
  return {
    name: "pocketpve:demo-public",
    apply: "build",
    // The demo answers /api inside the page: nothing to ask a server ahead.
    transformIndexHtml: (html) => html.replace(" data-early></script>", "></script>"),
    // After Vite copied web/public (which holds the root-relative originals).
    writeBundle: { order: "post", handler(out) {
      const manifest = JSON.parse(readFileSync("web/public/manifest.webmanifest", "utf8")) as Record<string, unknown>;
      const rel = (u: string) => `./${u.replace(/^\/+/, "")}`;
      manifest.name = "PocketPVE demo";
      manifest.short_name = "PocketPVE demo";
      manifest.id = "./";
      manifest.start_url = "./";
      manifest.scope = "./";
      manifest.icons = (manifest.icons as { src: string }[]).map((i) => ({ ...i, src: rel(i.src) }));
      manifest.shortcuts = (manifest.shortcuts as { url: string }[]).map((s) => ({ ...s, url: `./#${s.url}` }));
      writeFileSync(join(out.dir ?? "site/demo", "manifest.webmanifest"), JSON.stringify(manifest, null, 2) + "\n");
    } },
  };
}

/** Brotli and gzip copies next to the files of dist/, so the server has nothing to compress. Not
 *  for the demo: the site's host compresses by itself. */
function packedCopies(): Plugin {
  return {
    name: "pocketpve:packed-copies",
    apply: "build",
    writeBundle: { order: "post", sequential: true, handler: (out) => packDist(out.dir ?? "dist") },
  };
}

/** licenses.txt gets the npm packages in the build from Vite (build.license); this adds the fonts. */
function fontLicenses(): Plugin {
  return {
    name: "pocketpve:font-licenses",
    apply: "build",
    writeBundle: { order: "post", sequential: true, handler: (out) => {
      const fonts = ["jetbrains-mono", "fira-code"].map((f) => `\n## ${f} (font)\n\n${readFileSync(`web/src/assets/fonts/${f}/OFL.txt`, "utf8").trim()}\n`);
      appendFileSync(join(out.dir ?? "dist", "licenses.txt"), fonts.join(""));
    } },
  };
}

export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  const base = demo ? "./" : "/";
  return {
  root: "web",
  base,
  define: { __APP_VERSION__: JSON.stringify(pkg.version), "import.meta.env.VITE_DEMO": JSON.stringify(demo) },
  plugins: [react(), tailwindcss(), fontLicenses(), ...(demo ? [demoPublicFiles()] : [packedCopies()])],
  build: {
    outDir: demo ? "../site/demo" : "../dist",
    emptyOutDir: true,
    license: { fileName: "licenses.txt" },
    target: "es2022",
    rolldownOptions: {
      // Without this every module behind the ui/index.ts barrel counts as needed at startup,
      // though only some lazy screen uses it. They do nothing on import.
      treeshake: { moduleSideEffects: [{ test: /web[\\/]src[\\/]components[\\/]ui[\\/].*\.tsx?$/, sideEffects: false }] },
      output: {
        codeSplitting: {
          groups: [
            // Libraries change far less often than the app: their own chunk stays cached
            // across deploys.
            { name: "vendor", test: /node_modules[\\/](react|react-dom|scheduler|react-router|@tanstack)[\\/]/, priority: 3 },
            // Everything the app needs to start and to show Home, icons included, in one file:
            // the server speaks HTTP/1.1, where every extra file waits for a connection.
            { name: "app", tags: ["$initial"], priority: 2 },
            // Icons shared by several lazy chunks would otherwise become one tiny chunk each.
            // minShareCount keeps an icon used by a single (lazy) page in that page's chunk
            // instead of the shared icons chunk.
            { name: "icons", test: /node_modules[\\/]lucide-react/, minShareCount: 2 },
            // The same for the small parts of components/ui that lazy screens share.
            { name: "ui", test: /web[\\/]src[\\/]components[\\/]ui[\\/].*\.tsx$/, minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: {
    host: true,
    port: 5173,
    proxy: demo ? {} : { "/api": { target: api, ws: true } },
  },
  };
});
