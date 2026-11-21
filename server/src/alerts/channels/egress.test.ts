import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BlockedAddressError, classifyAddress, guardedFetch, guardedLookup } from "./egress.ts";
import { sendHttp } from "./send.ts";

describe("address classes", () => {
  it.each([
    ["127.0.0.1", "blocked"],
    ["127.8.9.10", "blocked"],
    ["0.0.0.0", "blocked"],
    ["169.254.169.254", "blocked"],
    ["169.254.10.1", "blocked"],
    ["224.0.0.251", "blocked"],
    ["255.255.255.255", "blocked"],
    ["::1", "blocked"],
    ["::", "blocked"],
    ["fe80::1", "blocked"],
    ["ff02::1", "blocked"],
    ["::ffff:127.0.0.1", "blocked"],
    ["::ffff:7f00:1", "blocked"],
    ["::ffff:a9fe:a9fe", "blocked"],
    ["[::1]", "blocked"],
    ["not-an-ip", "blocked"],
    ["10.1.2.3", "private"],
    ["172.20.0.1", "private"],
    ["10.20.0.165", "private"],
    ["100.79.232.109", "private"],
    ["fd7a:115c:a1e0::1", "private"],
    ["::ffff:192.168.1.1", "private"],
    ["1.1.1.1", "public"],
    ["2606:4700::1111", "public"],
  ])("%s is %s", (ip, cls) => expect(classifyAddress(ip)).toBe(cls));
});

describe("guarded fetch", () => {
  let server: Server;
  let port = 0;
  let hits = 0;
  beforeAll(async () => {
    server = createServer((_q, r) => {
      hits++;
      r.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("never reaches loopback, by IP, by name or as localhost, with or without LAN", async () => {
    for (const url of [`http://127.0.0.1:${port}/`, `https://127.0.0.1:${port}/`, `http://localhost:${port}/`, `https://[::1]:${port}/`, "http://169.254.169.254/latest/meta-data/"])
      for (const lan of [false, true]) await expect(guardedFetch(url, { method: "POST" }, { lan })).rejects.toBeInstanceOf(BlockedAddressError);
    expect(hits).toBe(0);
  });

  it("checks the addresses DNS returns, on each connection", async () => {
    const err = await new Promise<unknown>((resolve) => guardedLookup(new Set(["public", "private"]))("localhost", {}, (e) => resolve(e)));
    expect(err).toBeInstanceOf(BlockedAddressError);
  });

  it("allows http only with LAN and only to private addresses", async () => {
    await expect(guardedFetch("http://10.255.255.1/", { method: "POST" })).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(guardedFetch("http://1.1.1.1/", { method: "POST" }, { lan: true })).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(guardedFetch("ftp://10.0.0.1/", { method: "POST" }, { lan: true })).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("reports a blocked address as a final failure", async () => {
    await expect(sendHttp({ url: `http://127.0.0.1:${port}/`, lan: true, method: "POST", headers: {}, body: "{}" }, guardedFetch)).rejects.toMatchObject({
      message: "blocked address",
      retry: false,
    });
  });
});
