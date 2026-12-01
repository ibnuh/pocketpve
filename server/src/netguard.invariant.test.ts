// Invariants of address handling in the network guard and of static file serving
// (docs/invariants.md, rows N1-N3, X1).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalIp, prefixOf } from "./netguard.ts";
import { serveSpa } from "./static.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;

describe("netguard addresses", () => {
  it("N1 (exhaustive, 33 cases): prefixOf turns every contiguous IPv4 netmask into its prefix length", () => {
    for (let n = 0; n <= 32; n++) {
      const bits = "1".repeat(n).padEnd(32, "0");
      const mask = [0, 8, 16, 24].map((i) => Number.parseInt(bits.slice(i, i + 8), 2)).join(".");
      expect(prefixOf(mask)).toBe(String(n));
      expect(prefixOf(String(n))).toBe(String(n));
    }
  });

  it("N2: canonicalIp is idempotent, and every spelling of one IPv6 address gets one canonical form", () => {
    fc.assert(
      fc.property(fc.oneof(fc.ipV4(), fc.ipV6(), fc.ipV4Extended(), fc.string({ maxLength: 20 })), (raw) => {
        const c = canonicalIp(raw);
        if (c !== undefined) expect(canonicalIp(c)).toBe(c);
      }),
      { numRuns },
    );
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 }), fc.boolean(), (g, upper) => {
        const full = g.map((x) => x.toString(16).padStart(4, "0")).join(":");
        const short = g.map((x) => x.toString(16)).join(":");
        const a = canonicalIp(upper ? full.toUpperCase() : full);
        expect(a).toBeDefined();
        expect(canonicalIp(short)).toBe(a);
        expect(canonicalIp(`${short}/64`)).toBe(a);
      }),
      { numRuns },
    );
  });

  it("N3: an interface CIDR and its bare address canonicalize alike (the guard compares the two)", () => {
    fc.assert(
      fc.property(fc.ipV4(), fc.integer({ min: 0, max: 32 }), (ip, n) => {
        expect(canonicalIp(`${ip}/${n}`)).toBe(canonicalIp(ip));
      }),
      { numRuns },
    );
  });
});

describe("serveSpa", () => {
  let base: string;
  let app: Hono;
  const SECRET = "TOP-SECRET-OUTSIDE-ROOT";
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "pp-inv-static-"));
    await mkdir(join(base, "dist", "assets"), { recursive: true });
    await writeFile(join(base, "dist", "index.html"), "<html>app</html>");
    await writeFile(join(base, "dist", "assets", "a.js"), "console.log(1)");
    await writeFile(join(base, "secret.txt"), SECRET);
    await writeFile(join(base, "dist-secret.txt"), SECRET); // a sibling whose name starts like the root
    app = new Hono();
    app.use("*", serveSpa(join(base, "dist")));
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("X1: no request path reaches a file outside the build directory", async () => {
    const piece = fc.constantFrom("..", ".", "%2e%2e", "%2E.", "%2f", "%5c", "\\", "secret.txt", "dist", "dist-secret.txt", "assets", "a.js", "%00", "", "%252e%252e", "..%2f..", "index.html");
    await fc.assert(
      fc.asyncProperty(fc.array(piece, { minLength: 1, maxLength: 6 }), async (parts) => {
        const res = await app.request(`http://x/${parts.join("/")}`);
        const body = await res.text();
        expect(body.includes(SECRET)).toBe(false);
      }),
      { numRuns },
    );
  });
});
