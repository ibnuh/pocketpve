import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readNow, readQuietly } from "./ahead.ts";
import type { Read } from "./ahead.ts";
import { setHostId } from "./host.ts";
import { qk } from "./queries.ts";

const host = (id: string) => ({ id, name: id, pve: { url: "", tokenId: "" }, node: id, protectedVmids: [], features: {} });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

let client: QueryClient;
let asked: string[];
/** A read that takes `ms`; `asked` lists the ones that were sent. */
const read = (name: string, ms = 0, extra: Partial<Read> = {}): Read => ({
  queryKey: ["pve", name],
  queryFn: async () => {
    asked.push(name);
    await tick(ms);
    return name;
  },
  ...extra,
});

beforeEach(() => {
  asked = [];
  client = new QueryClient();
  client.setQueryData(qk.me, { authenticated: true, locked: false, hosts: [host("a"), host("b")] });
});
afterEach(() => {
  client.clear();
  setHostId(null);
});

describe("reading ahead on a press", () => {
  it("asks for everything at once, and not again for what is seconds old", async () => {
    readNow([read("x"), false, undefined, read("y")], client);
    expect(asked).toEqual(["x", "y"]);
    await tick(10);
    expect(client.getQueryData(["pve", "x"])).toBe("x");
    readNow([read("x"), read("z")], client);
    expect(asked).toEqual(["x", "y", "z"]);
  });

  it("asks again for what a finished task made outdated", async () => {
    readNow([read("x")], client);
    await tick(10);
    await client.invalidateQueries({ queryKey: ["pve"], refetchType: "none" });
    readNow([read("x")], client);
    expect(asked).toEqual(["x", "x"]);
  });
});

describe("reading ahead in the background", () => {
  it("runs two at a time and survives a failure, without a second try", async () => {
    const fail = vi.fn(async () => {
      throw new Error("no");
    });
    const done = readQuietly([read("1", 5), { queryKey: ["pve", "bad"], queryFn: fail }, read("2", 5), read("3", 5), read("4", 5)], client);
    expect(asked).toEqual(["1"]);
    expect(client.isFetching()).toBe(2);
    await done;
    expect(asked.sort()).toEqual(["1", "2", "3", "4"]);
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it("stops when another host is selected", async () => {
    const done = readQuietly([read("1", 10), read("2", 10), read("3"), read("4")], client);
    setHostId("b");
    await done;
    expect(asked).toEqual(["1", "2"]);
  });

  it("does nothing while signed out", async () => {
    client.setQueryData(qk.me, { authenticated: false });
    await readQuietly([read("1")], client);
    expect(asked).toEqual([]);
  });
});
