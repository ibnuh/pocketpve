import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { afterAll, describe, expect, it } from "vitest";
import { serveSpa } from "./static.ts";

// In a folder of its own: the file outside dist must not be shared with another test run.
const dir = mkdtempSync(join(tmpdir(), "pocketpve-static-"));
const dist = join(dir, "dist");
mkdirSync(dist);
mkdirSync(join(dist, "assets"));
writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
writeFileSync(join(dist, "sw.js"), "// sw");
writeFileSync(join(dist, "manifest.webmanifest"), "{}");
writeFileSync(join(dist, "assets", "index-abc123.js"), "console.log(1)");
const BIG = `export const words = ${JSON.stringify(Array.from({ length: 2000 }, (_, i) => `word${i % 50}`))};\n`;
writeFileSync(join(dist, "assets", "big-def456.js"), BIG);
writeFileSync(join(dir, "outside.txt"), "secret");
afterAll(() => rmSync(dir, { recursive: true }));

const app = new Hono().all("*", serveSpa(dist));
const get = (path: string, method = "GET") => app.request(path, { method });

describe("serveSpa", () => {
  it("serves index.html without caching", async () => {
    const res = await get("/");
    expect([res.status, res.headers.get("cache-control"), res.headers.get("content-type")]).toEqual([200, "no-cache", "text/html; charset=utf-8"]);
    expect(await res.text()).toContain("<title>app</title>");
  });

  it("serves hashed assets as immutable", async () => {
    const res = await get("/assets/index-abc123.js");
    expect([res.status, res.headers.get("cache-control")]).toEqual([200, "public, max-age=31536000, immutable"]);
    expect(res.headers.get("content-type")).toContain("text/javascript");
  });

  it("keeps the service worker and manifest revalidated", async () => {
    expect((await get("/sw.js")).headers.get("cache-control")).toBe("no-cache");
    const manifest = await get("/manifest.webmanifest");
    expect([manifest.headers.get("cache-control"), manifest.headers.get("content-type")]).toEqual(["no-cache", "application/manifest+json; charset=utf-8"]);
  });

  it("falls back to index.html for client routes but not for missing files", async () => {
    const route = await get("/guests/qemu/103");
    expect([route.status, route.headers.get("cache-control")]).toEqual([200, "no-cache"]);
    expect(await route.text()).toContain("<title>app</title>");
    expect((await get("/assets/missing-000.js")).status).toBe(404);
    expect((await get("/favicon.ico")).status).toBe(404);
  });

  it("does not leave the dist directory", async () => {
    for (const path of ["/%2e%2e/outside.txt", "/..%2foutside.txt", "/assets/%2e%2e/%2e%2e/outside.txt"]) {
      const res = await get(path);
      expect(await res.text()).not.toContain("secret");
    }
  });

  it("answers HEAD without a body and refuses other methods", async () => {
    const head = await get("/", "HEAD");
    expect([head.status, await head.text()]).toEqual([200, ""]);
    expect((await get("/", "POST")).status).toBe(404);
  });

  it("says so when the frontend is not built", async () => {
    const empty = new Hono().all("*", serveSpa(join(dist, "nope")));
    const res = await empty.request("/");
    expect([res.status, await res.text()]).toEqual([404, expect.stringContaining("not built")]);
  });

  it("answers a revalidation with 304 when the file has not changed", async () => {
    const first = await get("/sw.js");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"/);
    const again = await app.request("/sw.js", { headers: { "if-none-match": etag } });
    expect([again.status, again.headers.get("etag"), again.headers.get("cache-control"), await again.text()]).toEqual([304, etag, "no-cache", ""]);
    const changed = await app.request("/sw.js", { headers: { "if-none-match": 'W/"0-0"' } });
    expect(changed.status).toBe(200);
  });

  it("sends brotli or gzip copies made once in the background, and keeps them bounded", async () => {
    const spa = new Hono().use(compress()).all("*", serveSpa(dist));
    const fetchBig = (enc: string) => spa.request("/assets/big-def456.js", { headers: { "accept-encoding": enc } });
    // The first answer does not wait for brotli: it is gzipped on the fly.
    const cold = await fetchBig("gzip, br");
    expect(cold.headers.get("content-encoding")).toBe("gzip");
    let br = cold;
    for (let i = 0; i < 50 && br.headers.get("content-encoding") !== "br"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      br = await fetchBig("gzip, deflate, br");
    }
    expect([br.headers.get("content-encoding"), br.headers.get("vary"), br.headers.get("cache-control")]).toEqual(["br", "Accept-Encoding", "public, max-age=31536000, immutable"]);
    expect(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString()).toBe(BIG);
    const gz = await fetchBig("gzip");
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(BIG);
    expect(await (await fetchBig("identity")).text()).toBe(BIG);
    expect(await (await fetchBig("br;q=0, gzip;q=0")).text()).toBe(BIG);

    // A cache too small for the file never holds it: the file is still served.
    const tiny = new Hono().all("*", serveSpa(dist, { maxPackedBytes: 10 }));
    for (let i = 0; i < 3; i++) await tiny.request("/assets/big-def456.js", { headers: { "accept-encoding": "br" } });
    await new Promise((r) => setTimeout(r, 100));
    const plain = await tiny.request("/assets/big-def456.js", { headers: { "accept-encoding": "br" } });
    expect([plain.headers.get("content-encoding"), await plain.text()]).toEqual([null, BIG]);
  });
});
