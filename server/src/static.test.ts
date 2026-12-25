import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { afterAll, describe, expect, it } from "vitest";
import { packDist } from "./pack.ts";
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

  it("serves a client route with a dot in it to a navigation, and never for a missing script, style or image", async () => {
    const navigate = (path: string) => app.request(path, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
    for (const path of ["/storage/nas.local", "/tasks/UPID:pve:1:2:3:download:debian-12.iso:root@pam:", "/tasks/UPID:pve:1:2:3:vzstart:100:john.doe@pve:"]) {
      const res = await navigate(path);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([path, 200, "text/html; charset=utf-8"]);
      expect((await get(path)).status).toBe(404);
    }
    for (const path of ["/assets/missing-000.js", "/missing.css", "/icons/missing.PNG", "/favicon.ico"]) {
      expect([path, (await navigate(path)).status]).toEqual([path, 404]);
    }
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

describe("serveSpa with the copies made by the build", () => {
  const built = join(dir, "built");
  const js = join(built, "assets", "big-abc.js");
  mkdirSync(join(built, "assets"), { recursive: true });
  const ask = (spa: Hono, path: string, headers: Record<string, string> = {}, method = "GET") => spa.request(path, { method, headers });
  /** A fresh server over a fresh build. */
  const fresh = async (opts?: { maxPackedBytes?: number }) => {
    writeFileSync(join(built, "index.html"), `<!doctype html><title>app</title>${" ".repeat(2000)}`);
    writeFileSync(join(built, "small.js"), "// small");
    writeFileSync(join(built, "logo.png"), Buffer.alloc(4000));
    writeFileSync(js, BIG);
    await packDist(built);
    return new Hono().all("*", serveSpa(built, opts));
  };
  const encodingOf = (res: Response) => res.headers.get("content-encoding");

  it("packs only text files worth it", async () => {
    await fresh();
    const packed = ["index.html", "assets/big-abc.js", "small.js", "logo.png"].map((f) => [existsSync(join(built, `${f}.br`)), existsSync(join(built, `${f}.gz`))]);
    expect(packed).toEqual([[true, true], [true, true], [false, false], [false, false]]);
  });

  it("sends them from the first request on, with the headers of the original", async () => {
    const spa = await fresh();
    const plain = await ask(spa, "/assets/big-abc.js");
    // Side by side, as a browser asks: each gets the whole copy.
    for (const br of await Promise.all([1, 2, 3].map(() => ask(spa, "/assets/big-abc.js", { "accept-encoding": "gzip, deflate, br" })))) {
      const body = Buffer.from(await br.arrayBuffer());
      expect([br.status, encodingOf(br), br.headers.get("content-length")]).toEqual([200, "br", String(body.byteLength)]);
      expect(brotliDecompressSync(body).toString()).toBe(BIG);
      for (const h of ["etag", "vary", "cache-control", "content-type"]) expect(br.headers.get(h)).toBe(plain.headers.get(h));
    }
    expect([encodingOf(plain), plain.headers.get("vary"), await plain.text()]).toEqual([null, "Accept-Encoding", BIG]);
    // A client-side route is index.html, copy included.
    const route = await ask(spa, "/guests/qemu/103", { "accept-encoding": "br" });
    expect([encodingOf(route), route.headers.get("cache-control"), route.headers.get("content-type")]).toEqual(["br", "no-cache", "text/html; charset=utf-8"]);
  });

  it("follows Accept-Encoding, refusals included", async () => {
    const spa = await fresh();
    for (const [accept, encoding] of [["gzip", "gzip"], ["br;q=0, gzip", "gzip"], ["gzip;q=0, br;q=0.5", "br"], ["br;q=0, gzip;q=0", null], ["identity", null], ["deflate", null], ["br ;q=1, gzip ;q=1", "br"], ["gzip ;q=0", null]] as const) {
      const res = await ask(spa, "/assets/big-abc.js", { "accept-encoding": accept });
      const body = Buffer.from(await res.arrayBuffer());
      expect([accept, encodingOf(res)]).toEqual([accept, encoding]);
      expect((encoding === "br" ? brotliDecompressSync(body) : encoding === "gzip" ? gunzipSync(body) : body).toString()).toBe(BIG);
    }
  });

  it("answers 304 and HEAD as without them", async () => {
    const spa = await fresh();
    const headers = { "accept-encoding": "br" };
    const etag = (await ask(spa, "/", headers)).headers.get("etag")!;
    const again = await ask(spa, "/", { ...headers, "if-none-match": etag });
    expect([again.status, encodingOf(again), again.headers.get("etag"), again.headers.get("vary"), await again.text()]).toEqual([304, null, etag, "Accept-Encoding", ""]);
    const head = await ask(spa, "/", headers, "HEAD");
    expect([head.status, head.headers.get("etag"), await head.text()]).toEqual([200, etag, ""]);
  });

  it("does not serve a copy as a file of its own", async () => {
    const spa = await fresh();
    for (const path of ["/assets/big-abc.js.br", "/assets/big-abc.js.gz", "/index.html.br", "/index.html.GZ", "/index.html.br/", "/index.html%2ebr"])
      expect([path, (await ask(spa, path, { "accept-encoding": "br" })).status]).toEqual([path, 404]);
  });

  it("never sends a copy that is not of the file as it is now", async () => {
    const other = BIG.replace("word1", "WORD1"); // the same size, so only the content tells
    const cases: [string, () => void][] = [
      ["another build's", () => writeFileSync(`${js}.br`, brotliCompressSync(other))],
      ["cut short", () => writeFileSync(`${js}.br`, brotliCompressSync(BIG).subarray(0, 50))],
      ["empty", () => writeFileSync(`${js}.br`, "")],
      ["unpacking to more", () => writeFileSync(`${js}.br`, brotliCompressSync(BIG + BIG))],
    ];
    for (const [what, spoil] of cases) {
      const spa = await fresh();
      spoil();
      const cold = await ask(spa, "/assets/big-abc.js", { "accept-encoding": "br" });
      expect([what, encodingOf(cold), await cold.text()]).toEqual([what, null, BIG]);
      // The server then makes its own.
      await expect.poll(async () => encodingOf(await ask(spa, "/assets/big-abc.js", { "accept-encoding": "br" }))).toBe("br");
      const own = await ask(spa, "/assets/big-abc.js", { "accept-encoding": "br" });
      expect(brotliDecompressSync(Buffer.from(await own.arrayBuffer())).toString()).toBe(BIG);
    }
  });

  it("takes neither copy from memory once the file has changed", async () => {
    const spa = await fresh();
    for (const encoding of ["br", "gzip"]) expect(encodingOf(await ask(spa, "/assets/big-abc.js", { "accept-encoding": encoding }))).toBe(encoding);
    const other = BIG.replace("word1", "WORD1");
    writeFileSync(js, other);
    utimesSync(js, new Date(), new Date(Date.now() + 5000));
    for (const encoding of ["br", "gzip"]) expect(await (await ask(spa, "/assets/big-abc.js", { "accept-encoding": encoding })).text()).toBe(other);
  });

  it("keeps the copies in memory within the limit", async () => {
    const [br, gz] = [brotliCompressSync(BIG).byteLength, gzipSync(BIG).byteLength];
    // Too small for one, for both, and for either: every answer is right all the same.
    for (const maxPackedBytes of [10, Math.max(br, gz) + 5, 10_000]) {
      const spa = await fresh({ maxPackedBytes });
      for (const encoding of ["br", "gzip", "br", "gzip"]) {
        const res = await ask(spa, "/assets/big-abc.js", { "accept-encoding": encoding });
        const body = Buffer.from(await res.arrayBuffer());
        expect([encodingOf(res), (encoding === "br" ? brotliDecompressSync(body) : gunzipSync(body)).toString()]).toEqual([encoding, BIG]);
      }
    }
  });
});
