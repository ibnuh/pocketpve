/**
 * Compressed copies of the built SPA's files. `pnpm build` writes them next to the originals
 * (`app-x.js.br`, `app-x.js.gz`); the server sends those, and makes its own when a dist/ has none.
 */
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants as zlib, gunzip, gzip } from "node:zlib";

/** Content-Encoding names, the preferred one first. */
export type Encoding = "br" | "gzip";
const SUFFIX: Record<Encoding, string> = { br: ".br", gzip: ".gz" };

/** Text-like files worth compressing (images and woff2 already are). */
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".map", ".svg", ".ico", ".ttf", ".wasm", ".txt"]);
/** Smaller files are sent as they are: the headers would cost more than the saving. */
const MIN_PACK_BYTES = 1024;

const brotli = promisify(brotliCompress);
const unbrotli = promisify(brotliDecompress);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const isCompressible = (file: string, size: number) => size >= MIN_PACK_BYTES && COMPRESSIBLE.has(extname(file).toLowerCase());

/** Whether this is the name of a compressed copy, which is never a file of its own. */
export const isPackedCopy = (file: string) => Object.values(SUFFIX).includes(extname(file).toLowerCase());

/** As small as it gets: made once, sent many times. */
export const compressFile = (raw: Uint8Array, encoding: Encoding): Promise<Uint8Array> =>
  encoding === "br"
    ? brotli(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.byteLength } })
    : gzipAsync(raw, { level: 9 });

/** Writes the copies of every file worth it in `dir` (vite.config.ts, at the end of the build). */
export async function packDist(dir: string): Promise<void> {
  const names = await readdir(dir, { recursive: true });
  await Promise.all(
    names.map(async (name) => {
      const file = join(dir, name);
      const info = await stat(file);
      if (!info.isFile() || !isCompressible(file, info.size)) return;
      const raw = await readFile(file);
      for (const encoding of ["br", "gzip"] as const) await writeFile(file + SUFFIX[encoding], await compressFile(raw, encoding));
    }),
  );
}

/**
 * The copy the build made of `file`, or null when there is none or it does not unpack to
 * exactly what `file` holds now (cut short, or left over from another build). File times
 * would not tell: images, archives and copies change them.
 */
export async function readBuiltCopy(file: string, encoding: Encoding): Promise<Uint8Array | null> {
  try {
    const packed = await readFile(file + SUFFIX[encoding]);
    const raw = await readFile(file);
    const unpacked = await (encoding === "br" ? unbrotli : gunzipAsync)(packed, { maxOutputLength: raw.byteLength });
    return raw.equals(unpacked) ? packed : null;
  } catch {
    return null;
  }
}
