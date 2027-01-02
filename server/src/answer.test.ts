import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { PATCH, compressAnswers, createPolled, sharedJson } from "./answer.ts";
import type { AppEnv } from "./http.ts";

const big = { rows: Array.from({ length: 200 }, (_, i) => ({ time: i })) };
const app = new Hono<AppEnv>();
app.use(compressAnswers());
app.get("/small", (c) => c.json({ ok: true }));
app.get("/big", (c) => c.json(big));
app.get("/shared", (c) => sharedJson(c, big, big));

describe.each(["/big", "/shared"])("a large JSON answer (%s)", (path) => {
  it("is gzipped for a client that takes it, and plain for one that does not", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await app.request(path, { headers: { "accept-encoding": "gzip, br" } });
      expect([res.headers.get("content-encoding"), res.headers.get("vary")]).toEqual(["gzip", "Accept-Encoding"]);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(res.headers.get("content-length")).toBe(String(bytes.length));
      expect(JSON.parse(gunzipSync(bytes).toString())).toEqual(big);
    }
    for (const accept of [undefined, "gzip;q=0", "br"]) {
      const res = await app.request(path, accept ? { headers: { "accept-encoding": accept } } : {});
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(await res.json()).toEqual(big);
    }
  });
});

it("leaves a small answer as it is", async () => {
  const res = await app.request("/small", { headers: { "accept-encoding": "gzip" } });
  expect(res.headers.get("content-encoding")).toBeNull();
  expect(await res.json()).toEqual({ ok: true });
});

describe("a polled answer", () => {
  const list = (cpu: number) => Array.from({ length: 200 }, (_, i) => ({ id: `qemu/${i}`, cpu: i === 7 ? cpu : 0.5 }));
  function polled(values: unknown[]) {
    const answer = createPolled("id");
    const route = new Hono<AppEnv>();
    route.use(compressAnswers());
    route.get("/", (c) => answer(c, values.length > 1 ? values.shift() : values[0]));
    return (headers: Record<string, string> = {}) => route.request("/", { headers });
  }
  const held = (res: Response, patch = true) => ({ "if-none-match": res.headers.get("etag")!, ...(patch ? { "a-im": PATCH } : {}) });

  it("has no body when nothing changed, whatever order the keys and rows came in", async () => {
    const get = polled([list(1), list(1).map(({ id, cpu }) => ({ cpu, id })).reverse()]);
    const first = await get();
    const second = await get(held(first));
    expect([second.status, await second.text(), second.headers.get("etag")]).toEqual([304, "", first.headers.get("etag")]);
    // A proxy may have made the tag weak.
    expect((await get({ "if-none-match": `W/${first.headers.get("etag")!}` })).status).toBe(304);
  });

  it("is what changed for a client that can take it, and whole for any other", async () => {
    const get = polled([list(1), list(2)]);
    const first = await get();
    const patch = await get(held(first));
    expect([patch.status, patch.headers.get("im"), await patch.json()]).toEqual([226, PATCH, { "7": { cpu: 2 } }]);
    const whole = await get(held(first, false));
    expect([whole.status, whole.headers.get("im"), await whole.json()]).toEqual([200, null, list(2)]);
    expect(whole.headers.get("etag")).toBe(patch.headers.get("etag"));
  });

  it("is whole for a tag of another route, host or start of the server", async () => {
    const [a, b] = [polled([list(1)]), polled([list(1)])];
    const other = await b();
    for (const headers of [held(other), { "if-none-match": '"x.1"', "a-im": PATCH }, { "if-none-match": "*", "a-im": PATCH }, { "if-none-match": `"${(await a()).headers.get("etag")!.slice(1, -2)}99"`, "a-im": PATCH }]) {
      const res = await a(headers);
      expect([res.status, await res.json()]).toEqual([200, list(1)]);
    }
  });
});
