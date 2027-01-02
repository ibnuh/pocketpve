import { Hono } from "hono";
import { promisify } from "node:util";
import { constants, createGzip } from "node:zlib";
import { fail, failFrom, NODE_NAME, type AppEnv, type Ctx } from "../http.ts";
import { logReader, type LogStream } from "../log-read.ts";
import { encodePvePath, parsePvePath } from "../pvepath.ts";
import { acceptsEncoding } from "../static.ts";

/**
 * One JSON value per line, each sent as soon as it is there, with the compressed data cut after it:
 * the phone uses it at once, and hears something after every read of Proxmox (an empty line when there
 * is nothing to show yet), by which it tells a slow answer from a dead connection. The next one is
 * made only when the last was taken, so a long log is in memory one page at a time.
 */
async function send(c: Ctx, log: LogStream, gone: AbortController): Promise<Response> {
  // Until Proxmox answered once, a failure is this answer's status.
  let next: Awaited<ReturnType<LogStream["next"]>> | undefined = await log.next();
  const gz = acceptsEncoding(c.req.header("accept-encoding"), "gzip") ? createGzip() : null;
  const flush = gz && promisify((cb: () => void) => gz.flush(constants.Z_SYNC_FLUSH, cb));
  const encode = async (line: string, last: boolean): Promise<Uint8Array<ArrayBuffer>> => {
    if (!gz) return new TextEncoder().encode(line);
    const chunks: Buffer[] = [];
    const take = (b: Buffer) => void chunks.push(b);
    gz.on("data", take);
    if (last) await new Promise((resolve) => gz.once("end", resolve).end(line));
    else {
      gz.write(line);
      await flush!();
    }
    gz.off("data", take);
    return new Uint8Array(Buffer.concat(chunks));
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let value: unknown;
      let last = true;
      try {
        next ??= await log.next();
        value = next.value;
        last = !!next.done;
        next = undefined;
      } catch (e) {
        const res = failFrom(c, e);
        value = { error: { status: res.status, ...((await res.json()) as object) } };
      }
      controller.enqueue(await encode(value === null ? "\n" : `${JSON.stringify(value)}\n`, last));
      if (last) controller.close();
    },
    cancel() {
      gone.abort();
      gz?.destroy();
    },
  });
  return c.body(body, 200, {
    "Content-Type": "application/x-ndjson",
    // nginx would hold the parts back until it has a buffer full of them.
    "X-Accel-Buffering": "no",
    ...(gz ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
  });
}

/** `GET /api/host/log`: opens a firewall, service or task log (docs/app-api.md#opening-a-log). */
export function logRoutes() {
  const app = new Hono<AppEnv>();
  app.get("/", async (c) => {
    const { pve } = c.var.host;
    const segments = parsePvePath(c.req.query("path") ?? "");
    // The phone hung up: what Proxmox is doing it finishes, but it is asked for nothing more.
    const gone = new AbortController();
    const ask = (path: string) => (gone.signal.throwIfAborted(), pve.request("GET", path, { maxAgeMs: 0 }));
    const read =
      segments && NODE_NAME.test(segments[1] ?? "")
        ? logReader(async (of, query) => ask(`${encodePvePath(of)}?${query}`), segments, (name) => c.req.query(name))
        : null;
    if (!read) return fail(c, 400, "Not a log this can open");
    try {
      return await send(c, read(), gone);
    } catch (e) {
      return failFrom(c, e);
    }
  });
  return app;
}
