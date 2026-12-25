import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { MAX_ASKED, REQUEST_HEADER, createReceived } from "./received.ts";

const id = (n: number) => n.toString(16).padStart(16, "0");

function setup(keep?: number) {
  const received = createReceived(keep);
  const app = new Hono();
  let finish = () => {};
  app.use(received.middleware);
  app.get("/slow", async (c) => {
    await new Promise<void>((r) => (finish = r));
    return c.text("ok");
  });
  app.get("/broken", () => {
    throw new Error("x");
  });
  app.onError((_, c) => c.text("no", 500));
  app.get("/", (c) => c.text("ok"));
  const get = async (path: string, name: string) => app.request(path, { headers: { [REQUEST_HEADER]: name } });
  return { received, get, finish: () => finish() };
}

describe("createReceived", () => {
  it("knows a request while it runs, after it, and not before", async () => {
    const { received, get, finish } = setup();
    expect(received.progress(id(1))).toEqual({});
    const slow = get("/slow", id(1));
    await Promise.resolve();
    expect(received.progress(`${id(1)},${id(2)}`)).toEqual({ [id(1)]: "running" });
    finish();
    expect((await slow).headers.get(REQUEST_HEADER)).toBe("1");
    expect(received.progress(id(1))).toEqual({ [id(1)]: "answered" });
  });

  it("counts a request that failed as answered", async () => {
    const { received, get } = setup();
    expect((await get("/broken", id(1))).status).toBe(500);
    expect(received.progress(id(1))).toEqual({ [id(1)]: "answered" });
  });

  it("ignores anything that is not an id", async () => {
    const { received, get } = setup();
    for (const name of ["", "x", "__proto__", "A".repeat(16), id(1) + "0"]) {
      expect((await get("/", name)).headers.get(REQUEST_HEADER)).toBeNull();
      expect(received.progress(name)).toEqual({});
    }
  });

  it("forgets the oldest finished ones, never one that still runs", async () => {
    const { received, get, finish } = setup(3);
    const slow = get("/slow", id(100));
    for (let n = 1; n <= 5; n++) await get("/", id(n));
    const all = [100, 1, 2, 3, 4, 5].map(id).join(",");
    expect(Object.keys(received.progress(all)).sort()).toEqual([3, 4, 5, 100].map(id));
    finish();
    await slow;
  });

  it("answers about a limited number at once", async () => {
    const { received, get } = setup();
    await get("/", id(1));
    expect(received.progress([...Array.from({ length: MAX_ASKED }, () => "x"), id(1)].join(","))).toEqual({});
  });
});
