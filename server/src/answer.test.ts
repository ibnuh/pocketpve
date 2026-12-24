import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { compressAnswers, sharedJson } from "./answer.ts";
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
