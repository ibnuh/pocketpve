/** Sending JSON answers: compressed without web streams, and once for those sent to many. */
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Ctx } from "./http.ts";

/** A smaller answer is not worth compressing (it fits one packet). */
export const MIN_GZIP_BYTES = 1024;
const JSON_TYPE = "application/json";
const gzipAsync = promisify(gzip);

/** As `acceptsEncoding` of static.ts, for gzip. */
function acceptsGzip(header: string | undefined): boolean {
  return !!header && header.toLowerCase().split(",").some((part) => {
    const [name, ...params] = part.split(";").map((p) => p.trim());
    const q = params.find((p) => p.startsWith("q="));
    return name === "gzip" && (q === undefined || Number(q.slice(2)) > 0);
  });
}

/**
 * Compresses answers. Hono's `compress` puts every one, however small, through a web stream,
 * which costs more than the route behind it: finished JSON is read whole and gzipped in one
 * go. Everything else (files, streams, deflate-only clients) is still left to Hono.
 */
export function compressAnswers(): MiddlewareHandler {
  const other = compress();
  return async (c, next) => {
    await next();
    const res = c.res;
    if (
      c.req.method === "HEAD" ||
      res.headers.get("content-type") !== JSON_TYPE ||
      res.headers.has("content-encoding") ||
      !acceptsGzip(c.req.header("accept-encoding"))
    )
      return void (await other(c, async () => {}));
    let body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (body.byteLength >= MIN_GZIP_BYTES) {
      body = new Uint8Array(await gzipAsync(body));
      headers.set("Content-Encoding", "gzip");
      headers.append("Vary", "Accept-Encoding");
    }
    headers.set("Content-Length", String(body.byteLength));
    // Cleared first: assigning over a response would copy it through a stream again.
    c.res = undefined;
    c.res = new Response(body, { status: res.status, headers });
  };
}

const encoded = new WeakMap<object, { text: string; gz?: Promise<Uint8Array<ArrayBuffer>> }>();

/**
 * `value` as a JSON answer, serialised and compressed once for each `key`: for a cached
 * answer that goes to every client asking. Neither may change after the first call.
 */
export async function sharedJson(c: Ctx, key: object, value: unknown, status = 200) {
  let made = encoded.get(key);
  if (!made) encoded.set(key, (made = { text: JSON.stringify(value) }));
  const headers: Record<string, string> = { "Content-Type": JSON_TYPE };
  // Byte length is at least the text's, so nothing small is taken for large.
  if (made.text.length < MIN_GZIP_BYTES || c.req.method === "HEAD" || !acceptsGzip(c.req.header("accept-encoding")))
    return c.body(made.text, status as ContentfulStatusCode, headers);
  made.gz ??= gzipAsync(made.text).then((b) => new Uint8Array(b));
  const body = await made.gz;
  Object.assign(headers, { "Content-Encoding": "gzip", "Content-Length": String(body.byteLength), Vary: "Accept-Encoding" });
  return c.body(body, status as ContentfulStatusCode, headers);
}
