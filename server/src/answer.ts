/** Sending JSON answers: compressed without web streams, and once for those sent to many. */
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createTracker } from "./delta.ts";
import type { Ctx } from "./http.ts";
import { acceptsEncoding } from "./static.ts";

/** A smaller answer is not worth compressing (it fits one packet). */
export const MIN_GZIP_BYTES = 1024;
const JSON_TYPE = "application/json";
const gzipAsync = promisify(gzip);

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
    if (res.status === 304) return;
    if (
      c.req.method === "HEAD" ||
      res.headers.get("content-type") !== JSON_TYPE ||
      res.headers.has("content-encoding") ||
      !acceptsEncoding(c.req.header("accept-encoding"), "gzip")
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

interface Encoded {
  text: string;
  gz?: Promise<Uint8Array<ArrayBuffer>>;
}

async function send(c: Ctx, made: Encoded, status: number, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "Content-Type": JSON_TYPE, ...extra };
  // Byte length is at least the text's, so nothing small is taken for large.
  if (made.text.length < MIN_GZIP_BYTES || c.req.method === "HEAD" || !acceptsEncoding(c.req.header("accept-encoding"), "gzip"))
    return c.body(made.text, status as ContentfulStatusCode, headers);
  made.gz ??= gzipAsync(made.text).then((b) => new Uint8Array(b));
  const body = await made.gz;
  Object.assign(headers, { "Content-Encoding": "gzip", "Content-Length": String(body.byteLength), Vary: "Accept-Encoding" });
  return c.body(body, status as ContentfulStatusCode, headers);
}

const encoded = new WeakMap<object, Encoded>();

/**
 * `value` as a JSON answer, serialised and compressed once for each `key`: for a cached
 * answer that goes to every client asking. Neither may change after the first call.
 */
export async function sharedJson(c: Ctx, key: object, value: unknown, status = 200) {
  let made = encoded.get(key);
  if (!made) encoded.set(key, (made = { text: JSON.stringify(value) }));
  return send(c, made, status);
}

/** `A-IM` of a client that can apply a patch (RFC 3229), and `IM` of an answer that is one. */
export const PATCH = "pocketpve-patch";

/** Patches kept for the clients still to ask. Open apps are a few versions apart; a client that
 *  asks from every version there was must not fill the memory. */
const MAX_PATCHES = 32;

/**
 * Answers of one route that is polled, and large: what was just read, told by what changed since
 * the answer the client still has (its `If-None-Match`). 304 when nothing did, 226 with a patch
 * (delta.ts) for a client that takes one, else all of it. Each is written and compressed once,
 * however many clients are at the same version. `key` is that of `createTracker`.
 */
export function createPolled(key?: string) {
  const tracker = createTracker(key);
  let version = 0;
  /** By the version a patch starts from; 0 is the whole answer. */
  const made = new Map<number, Encoded>();
  return async (c: Ctx, value: unknown) => {
    tracker.take(value);
    if (tracker.version !== version) {
      version = tracker.version;
      made.clear();
    }
    const headers = { ETag: `"${tracker.tag}"` };
    // A proxy that compresses by itself makes a tag weak.
    const held = /^(?:W\/)?"([^"]*)"$/.exec(c.req.header("if-none-match") ?? "")?.[1];
    const since = held === undefined ? undefined : tracker.known(held);
    if (since === version) return c.body(null, 304, headers);
    const from = since !== undefined && c.req.header("a-im") === PATCH ? since : 0;
    let answer = made.get(from);
    if (!answer) {
      answer = { text: JSON.stringify(from ? tracker.patch(from) : tracker.value) };
      if (!from || made.size < MAX_PATCHES) made.set(from, answer);
    }
    return send(c, answer, from ? 226 : 200, from ? { ...headers, IM: PATCH } : headers);
  };
}
