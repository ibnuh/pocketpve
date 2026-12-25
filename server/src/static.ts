import { readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type { MiddlewareHandler } from "hono";
import { compressFile, isCompressible, isPackedCopy, readBuiltCopy } from "./pack.ts";
import type { Encoding } from "./pack.ts";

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

/** Bigger files are not kept compressed in memory (the response compression still gzips them). */
const MAX_PACK_FILE = 8 * 1024 * 1024;
/** All compressed copies together stay under this (least recently used out); the whole SPA is about 2 MB. */
export const MAX_PACKED_BYTES = 24 * 1024 * 1024;

const fileStat = (path: string) => stat(path).then((s) => (s.isFile() ? s : null), () => null);

/** A weak validator from size and modification time: a rebuild changes it. */
const etagOf = (s: Stats) => `W/"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;

export function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const [name, ...params] = part.toLowerCase().split(";").map((p) => p.trim());
    if (name !== encoding) return false;
    const q = params.find((p) => p.startsWith("q="));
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
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * Compressed copies of the SPA's files, each encoding only once a browser asks for it. The copy
 * made by the build is read and checked while the first request waits. A dist/ without one gets
 * it made here in the background (until then the file goes out gzipped on the fly).
 */
function createPackCache(maxBytes: number) {
  const packs = new Map<string, Packed>();
  const loading = new Map<string, Promise<Packed | null>>();
  const compressing = new Set<string>();
  let total = 0;

  function drop(key: string): void {
    total -= packs.get(key)?.bytes.byteLength ?? 0;
    packs.delete(key);
  }

  function keep(key: string, etag: string, copy: Uint8Array): Packed {
    const packed: Packed = { etag, bytes: new Uint8Array(copy) };
    drop(key);
    if (packed.bytes.byteLength > maxBytes) return packed;
    packs.set(key, packed);
    total += packed.bytes.byteLength;
    for (const old of packs.keys()) {
      if (total <= maxBytes) break;
      drop(old);
    }
    return packed;
  }

  async function compress(key: string, file: string, encoding: Encoding, etag: string): Promise<void> {
    compressing.add(key);
    try {
      keep(key, etag, await compressFile(await readFile(file), encoding));
    } catch {
      // Served uncompressed-then-gzipped as before; the next request tries again.
    } finally {
      compressing.delete(key);
    }
  }

  async function load(key: string, file: string, encoding: Encoding, etag: string): Promise<Packed | null> {
    const built = await readBuiltCopy(file, encoding);
    if (built) return keep(key, etag, built);
    void compress(key, file, encoding, etag);
    return null;
  }

  /** The copy to send, or null while there is none. Never waits for compression. */
  return async (file: string, encoding: Encoding, etag: string): Promise<Uint8Array<ArrayBuffer> | null> => {
    const key = `${encoding}:${file}`;
    const hit = packs.get(key);
    if (hit?.etag === etag) {
      // Last in the map is last to go.
      packs.delete(key);
      packs.set(key, hit);
      return hit.bytes;
    }
    if (compressing.has(key)) return null;
    let pending = loading.get(key);
    if (!pending) loading.set(key, (pending = load(key, file, encoding, etag).finally(() => loading.delete(key))));
    const packed = await pending;
    // Another request may have started it for an earlier version of the file.
    return packed?.etag === etag ? packed.bytes : null;
  };
}

/** Serves the built SPA. `dist/` is looked up per request, so a later `pnpm build` is picked up. */
export function serveSpa(distDir: string, { maxPackedBytes = MAX_PACKED_BYTES }: { maxPackedBytes?: number } = {}): MiddlewareHandler {
  const root = resolve(distDir);
  const packedCopy = createPackCache(maxPackedBytes);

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
    if (isPackedCopy(file)) return c.text("Not found", 404);

    let info = await fileStat(file);
    if (!info) {
      // Unknown paths are client-side routes. One with a dot (a storage "nas.local", a user in a
      // task id) only for a navigation, and never one that names a file of the build.
      const dot = extname(pathname).toLowerCase();
      if (dot && (dot in TYPES || file.startsWith(join(root, "assets") + sep) || !c.req.header("accept")?.includes("text/html")))
        return c.text("Not found", 404);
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
    const compressible = isCompressible(file, info.size);
    const headers: Record<string, string> = {
      "Content-Type": TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      ETag: etag,
    };
    if (compressible) headers.Vary = "Accept-Encoding";
    if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    if (c.req.method === "HEAD") return c.body(null, 200, headers);

    if (compressible && info.size <= MAX_PACK_FILE) {
      const accept = c.req.header("accept-encoding");
      const encoding = acceptsEncoding(accept, "br") ? "br" : acceptsEncoding(accept, "gzip") ? "gzip" : null;
      const packed = encoding && (await packedCopy(file, encoding, etag));
      if (packed) return c.body(packed, 200, { ...headers, "Content-Encoding": encoding, "Content-Length": String(packed.byteLength) });
    }
    return c.body(new Uint8Array(await readFile(file)), 200, headers);
  };
}
