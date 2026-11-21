import { readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import type { MiddlewareHandler } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

/** Text-like files worth compressing (images and woff2 already are). */
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".map", ".svg", ".ico", ".ttf", ".wasm", ".txt"]);
/** Smaller files are sent as they are: the headers would cost more than the saving. */
const MIN_PACK_BYTES = 1024;
/** Bigger files are not kept compressed in memory (the response compression still gzips them). */
const MAX_PACK_FILE = 8 * 1024 * 1024;
/** All compressed copies together stay under this (least recently used out); the whole SPA is about 2 MB. */
export const MAX_PACKED_BYTES = 24 * 1024 * 1024;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const fileStat = (path: string) => stat(path).then((s) => (s.isFile() ? s : null), () => null);

/** A weak validator from size and modification time: a rebuild changes it. */
const etagOf = (s: Stats) => `W/"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;

function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (name !== encoding) return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = etag.replace(/^W\//, "");
  return header.split(",").some((t) => t.trim() === "*" || t.trim().replace(/^W\//, "") === bare);
}

interface Packed {
  /** Size and mtime of the file it was made from. */
  etag: string;
  br: Uint8Array<ArrayBuffer>;
  gz: Uint8Array<ArrayBuffer>;
}

/**
 * Brotli and gzip copies of the SPA's files, made once in the background the first time a file
 * is asked for (until then it goes out gzipped on the fly) and dropped when the file changes.
 */
function createPackCache(maxBytes: number) {
  const packs = new Map<string, Packed>();
  const busy = new Set<string>();
  let total = 0;
  const sizeOf = (p: Packed) => p.br.byteLength + p.gz.byteLength;

  function drop(file: string): void {
    const old = packs.get(file);
    if (!old) return;
    packs.delete(file);
    total -= sizeOf(old);
  }

  return {
    get(file: string, etag: string): Packed | null {
      const hit = packs.get(file);
      if (!hit) return null;
      if (hit.etag !== etag) {
        drop(file);
        return null;
      }
      packs.delete(file);
      packs.set(file, hit);
      return hit;
    },
    /** Compresses in the background; a request never waits for it. */
    prepare(file: string, etag: string): void {
      if (busy.has(file)) return;
      busy.add(file);
      void (async () => {
        try {
          const raw = await readFile(file);
          const [br, gz] = await Promise.all([
            brotli(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.byteLength } }),
            gzipAsync(raw, { level: 9 }),
          ]);
          const packed: Packed = { etag, br: new Uint8Array(br), gz: new Uint8Array(gz) };
          if (sizeOf(packed) > maxBytes) return;
          drop(file);
          packs.set(file, packed);
          total += sizeOf(packed);
          for (const [k, v] of packs) {
            if (total <= maxBytes) break;
            packs.delete(k);
            total -= sizeOf(v);
          }
        } catch {
          // Served uncompressed-then-gzipped as before; the next request tries again.
        } finally {
          busy.delete(file);
        }
      })();
    },
    get bytes() {
      return total;
    },
  };
}

/** Serves the built SPA. `dist/` is looked up per request, so a later `pnpm build` is picked up. */
export function serveSpa(distDir: string, { maxPackedBytes = MAX_PACKED_BYTES }: { maxPackedBytes?: number } = {}): MiddlewareHandler {
  const root = resolve(distDir);
  const packs = createPackCache(maxPackedBytes);

  return async (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.json({ message: "Not found" }, 404);
    let pathname: string;
    try {
      pathname = decodeURIComponent(c.req.path);
    } catch {
      return c.text("Bad request", 400);
    }
    let file = resolve(join(root, pathname));
    if (pathname.includes("\0") || (file !== root && !file.startsWith(root + sep))) return c.text("Not found", 404);

    let info = await fileStat(file);
    if (!info) {
      // Unknown paths without a file extension are client-side routes.
      if (extname(pathname)) return c.text("Not found", 404);
      file = join(root, "index.html");
      info = await fileStat(file);
      if (!info) return c.text("PocketPVE frontend is not built yet (run: pnpm build)", 404);
    }

    // Vite puts content-hashed files in assets/; everything else (index.html, sw.js,
    // the manifest, icons) must be revalidated so a new deploy is picked up. The ETag makes
    // that revalidation a 304 instead of the whole file.
    const hashed = file.startsWith(join(root, "assets") + sep);
    const ext = extname(file).toLowerCase();
    const etag = etagOf(info);
    const compressible = COMPRESSIBLE.has(ext) && info.size >= MIN_PACK_BYTES;
    const headers: Record<string, string> = {
      "Content-Type": TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      ETag: etag,
    };
    if (compressible) headers.Vary = "Accept-Encoding";
    if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    if (c.req.method === "HEAD") return c.body(null, 200, headers);

    if (compressible && info.size <= MAX_PACK_FILE) {
      const packed = packs.get(file, etag);
      const accept = c.req.header("accept-encoding");
      if (packed && acceptsEncoding(accept, "br"))
        return c.body(packed.br, 200, { ...headers, "Content-Encoding": "br", "Content-Length": String(packed.br.byteLength) });
      if (packed && acceptsEncoding(accept, "gzip"))
        return c.body(packed.gz, 200, { ...headers, "Content-Encoding": "gzip", "Content-Length": String(packed.gz.byteLength) });
      if (!packed) packs.prepare(file, etag);
    }
    return c.body(new Uint8Array(await readFile(file)), 200, headers);
  };
}
