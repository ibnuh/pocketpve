import { defineConfig } from "vite";
import type { Plugin } from "vite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import pkg from "./package.json" with { type: "json" };

const api = `http://127.0.0.1:${process.env.PORT ?? 8600}`;

/** `pnpm build:demo` (mode "demo"): the in-browser demo with a simulated backend, written to
 *  site/demo/ for the landing page. The base is relative and the router uses the URL hash, so
 *  the static files work under any sub-path (/demo/, /pocketpve/demo/) without a fallback
 *  route. Every demo-only branch is guarded by `import.meta.env.VITE_DEMO`, a literal
 *  `false` in the normal build, so none of it reaches dist/. */

/** Home is where the app (and the installed PWA) opens: preload its route chunk and the chunks
 *  it imports next to the entry's, instead of discovering them only after the entry ran. The
 *  service worker precaches every /assets/ URL in index.html, so this also covers offline starts. */
function preloadRoute(page: string, base: string): Plugin {
  return {
    name: "pocketpve:preload-route",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return html;
        const chunks = Object.values(bundle).filter((c) => c.type === "chunk");
        const route = chunks.find((c) => c.facadeModuleId?.endsWith(page));
        if (!route) throw new Error(`preloadRoute: no chunk for ${page}`);
        const seen = new Set<string>();
        const walk = (file: string) => {
          if (seen.has(file)) return;
          seen.add(file);
          const c = bundle[file];
          if (c?.type === "chunk") c.imports.forEach(walk);
        };
        walk(route.fileName);
        return [...seen]
          .filter((f) => !html.includes(`${f}"`))
          .map((f) => ({ tag: "link", attrs: { rel: "modulepreload", crossorigin: true, href: `${base}${f}` }, injectTo: "head" as const }));
      },
    },
  };
}

/** The demo's copies of the root-relative public files (manifest, service worker). */
function demoPublicFiles(): Plugin {
  return {
    name: "pocketpve:demo-public",
    apply: "build",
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

export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  const base = demo ? "./" : "/";
  return {
  root: "web",
  base,
  define: { __APP_VERSION__: JSON.stringify(pkg.version), "import.meta.env.VITE_DEMO": JSON.stringify(demo) },
  plugins: [react(), tailwindcss(), preloadRoute("/src/pages/Home.tsx", base), ...(demo ? [demoPublicFiles()] : [])],
  build: {
    outDir: demo ? "../site/demo" : "../dist",
    emptyOutDir: true,
    target: "es2022",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Libraries change far less often than the app: their own chunk stays cached
            // across deploys.
            { name: "vendor", test: /node_modules[\\/](react|react-dom|scheduler|react-router|@tanstack)[\\/]/, priority: 2 },
            // Icons shared by several chunks would otherwise become one tiny chunk each.
            // minShareCount keeps an icon used by a single (lazy) page in that page's chunk
            // instead of the startup-preloaded icons chunk.
            { name: "icons", test: /node_modules[\\/]lucide-react/, minShareCount: 2 },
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
