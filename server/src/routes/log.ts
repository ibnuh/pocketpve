import { Hono } from "hono";
import { promisify } from "node:util";
import { constants, createGzip } from "node:zlib";
import { MIN_GZIP_BYTES } from "../answer.ts";
import { fail, failFrom, NODE_NAME, type AppEnv, type Ctx } from "../http.ts";
import { logReader, type LogAnswer } from "../log-read.ts";
import { encodePvePath, parsePvePath } from "../pvepath.ts";
import { acceptsEncoding } from "../static.ts";

/**
 * The parts as one JSON list, each on a line of its own, and the compressed data cut after the first:
 * whoever reads the answer as it arrives has the first part whole as soon as its bytes are there.
 */
async function send(c: Ctx, [head, ...rest]: LogAnswer): Promise<Response> {
  const first = `[${JSON.stringify(head)}`;
  const others = `${rest.map((p) => `,\n${JSON.stringify(p)}`).join("")}]`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (first.length + others.length < MIN_GZIP_BYTES || !acceptsEncoding(c.req.header("accept-encoding"), "gzip")) return c.body(first + others, 200, headers);
  const gz = createGzip();
  const chunks: Buffer[] = [];
  const done = new Promise((resolve, reject) => gz.on("data", (b: Buffer) => chunks.push(b)).on("end", resolve).on("error", reject));
  if (rest.length) {
    gz.write(`${first},\n`);
    await promisify((cb: () => void) => gz.flush(constants.Z_SYNC_FLUSH, cb))();
    gz.end(others.slice(2));
  } else gz.end(first + others);
  await done;
  const body = new Uint8Array(Buffer.concat(chunks));
  return c.body(body, 200, { ...headers, "Content-Encoding": "gzip", "Content-Length": String(body.byteLength), Vary: "Accept-Encoding" });
}

/** `GET /api/host/log`: opens a firewall, service or task log (docs/app-api.md#opening-a-log). */
export function logRoutes() {
  const app = new Hono<AppEnv>();
  app.get("/", async (c) => {
    const { pve } = c.var.host;
    const segments = parsePvePath(c.req.query("path") ?? "");
    const read =
      segments && NODE_NAME.test(segments[1] ?? "")
        ? logReader((of, query) => pve.request("GET", `${encodePvePath(of)}?${query}`, { maxAgeMs: 0 }), segments, (name) => c.req.query(name))
        : null;
    if (!read) return fail(c, 400, "Not a log this can open");
    try {
      return await send(c, await read());
    } catch (e) {
      return failFrom(c, e);
    }
  });
  return app;
}
