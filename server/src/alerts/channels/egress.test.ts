import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BlockedAddressError, checkHostEgress, classifyAddress, guardedConnect, guardedFetch, guardedLookup } from "./egress.ts";
import { DeliveryError, buildEmail, createNodemailerSend, nodemailerSend, sendHttp, type MailRequest } from "./send.ts";

// Names under `.rebind.test` resolve to loopback or the metadata address (a DNS rebinding
// attacker's answer); every other name goes to the real resolver.
vi.mock("node:dns", async (orig) => {
  const real = await orig<typeof import("node:dns")>();
  const fake: Record<string, string> = { "loop.rebind.test": "127.0.0.1", "meta.rebind.test": "169.254.169.254", "v6.rebind.test": "::1" };
  const lookup = (host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
    const ip = fake[host];
    if (!ip) return (real.lookup as unknown as (...a: unknown[]) => void)(host, opts, cb);
    const family = ip.includes(":") ? 6 : 4;
    const all = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all;
    setImmediate(() => (all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family)));
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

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
    ["100.64.0.7", "private"],
    ["fd7a:115c:a1e0::1", "private"],
    ["::ffff:192.168.1.1", "private"],
    ["1.1.1.1", "public"],
    ["2606:4700::1111", "public"],
    // Non-canonical spellings of mapped addresses classify as their IPv4 address.
    ["0:0:0:0:0:ffff:7f00:1", "blocked"],
    ["::FFFF:127.0.0.1", "blocked"],
    ["::ffff:0a00:0001", "private"],
    ["::ffff:8.8.8.8", "public"],
    ["::ffff:808:808", "public"],
    ["8.8.8.8", "public"],
    // Special IPv6 ranges that carry or stand for an IPv4 address.
    ["::7f00:1", "blocked"], // IPv4-compatible (deprecated) ::127.0.0.1
    ["::8.8.8.8", "blocked"],
    ["::ffff:0:7f00:1", "blocked"], // SIIT IPv4-translated
    ["::ffff:0:808:808", "blocked"],
    ["64:ff9b::7f00:1", "blocked"], // well-known NAT64
    ["64:ff9b:1::a9fe:a9fe", "blocked"], // local-use NAT64
    ["fec0::1", "blocked"], // site-local (deprecated)
    ["feff::1", "blocked"],
    ["2002:7f00:1::1", "blocked"], // 6to4
    ["2001:0:4136:e378::1", "blocked"], // Teredo
    ["2001:4860:4860::8888", "public"], // outside Teredo's /32
    ["2003::1", "public"],
    // Metadata services inside the private ranges; their neighbours stay usable.
    ["100.100.100.200", "blocked"],
    ["::ffff:100.100.100.200", "blocked"],
    ["::ffff:6464:64c8", "blocked"],
    ["64:ff9b::6464:64c8", "blocked"],
    ["fd00:ec2::254", "blocked"],
    ["FD00:0EC2:0:0:0:0:0:0254", "blocked"],
    ["fd20:ce::254", "blocked"],
    ["100.100.100.201", "private"],
    ["fd00:ec2::253", "private"],
    ["fd20:ce::255", "private"],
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

  it("refuses localhost names and blocked literals before it connects", async () => {
    for (const url of ["https://localhost./", "https://ntfy.localhost/", "https://ntfy.localhost./", "https://[::ffff:127.0.0.1]/", "https://2130706433/"])
      await expect(guardedFetch(url, { method: "POST" }), url).rejects.toBeInstanceOf(BlockedAddressError);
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

describe("SMTP egress", () => {
  it("checkHostEgress refuses localhost names and blocked literals, and strips brackets", () => {
    for (const h of ["localhost", "LOCALHOST", "mail.localhost", "localhost.", "127.0.0.1", "[::1]", "::1", "169.254.169.254", "0.0.0.0", "[::ffff:127.0.0.1]", "fe80::1%eth0", ""])
      expect(() => checkHostEgress(h), h).toThrow(BlockedAddressError);
    expect(checkHostEgress("smtp.example.com")).toBe("smtp.example.com");
    expect(checkHostEgress("10.0.0.5")).toBe("10.0.0.5");
    expect(checkHostEgress("[2606:4700::1111]")).toBe("2606:4700::1111");
  });

  let tcp: TcpServer;
  let port = 0;
  let accepted = 0;
  beforeAll(async () => {
    tcp = createTcpServer((s) => {
      accepted++;
      s.on("error", () => {});
      s.end("220 nope\r\n");
    });
    await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
    port = (tcp.address() as { port: number }).port;
  });
  afterAll(() => tcp.close());

  it("guardedConnect refuses a name that DNS resolves to loopback or the metadata service", async () => {
    for (const h of ["loop.rebind.test", "meta.rebind.test", "v6.rebind.test"])
      await expect(guardedConnect(h, port), h).rejects.toMatchObject({ code: "EBLOCKED" });
    expect(accepted).toBe(0);
  });

  it("guardedConnect connects where the policy allows", async () => {
    const sock = await guardedConnect("127.0.0.1", port, { allowed: new Set(["blocked"]) });
    sock.destroy();
    expect(accepted).toBe(1);
    accepted = 0;
  });

  const req = (host: string): MailRequest =>
    buildEmail(
      { enabled: true, secrets: { password: "pw" }, host, port, security: "starttls", username: "u", from: "a@example.com", to: "b@example.com" } as never,
      { kind: "test", severity: "warning", title: "t", body: "b", path: "/" },
      null,
    );

  it("an email to loopback, localhost, the metadata service or a rebinding name fails at once as a final 'blocked address'", async () => {
    for (const host of ["127.0.0.1", "[::1]", "::1", "0.0.0.0", "[::ffff:127.0.0.1]", "localhost", "smtp.localhost", "169.254.169.254", "loop.rebind.test", "meta.rebind.test"]) {
      const err = await nodemailerSend(req(host)).catch((e: unknown) => e);
      expect(err, host).toBeInstanceOf(DeliveryError);
      expect(err, host).toMatchObject({ message: "blocked address", retry: false });
    }
    expect(accepted).toBe(0);
  });

  it("a rebinding name is refused for a TLS-from-the-start (465) server too", async () => {
    const r = req("loop.rebind.test");
    const err = await createNodemailerSend()({ ...r, transport: { ...r.transport, secure: true, requireTLS: false } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "blocked address", retry: false });
    expect(accepted).toBe(0);
  });
});
