import { afterEach, describe, expect, it, vi } from "vitest";
import { checkForUpdate } from "./sw.ts";

const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });

describe("checkForUpdate", () => {
  afterEach(() => vi.unstubAllGlobals());
  const running = () => vi.stubGlobal("document", { querySelectorAll: () => [{ src: "https://app.test/assets/a.js" }] });

  it.each([
    ["the same build", '<script src="/assets/a.js"></script>', false],
    ["a new build", '<script src="/assets/b.js"></script>', true],
  ])("answers for %s", async (_, page, expected) => {
    running();
    vi.stubGlobal("fetch", async () => html(page));
    expect(await checkForUpdate()).toBe(expected);
  });

  it.each([
    ["offline", () => Promise.reject(new TypeError("offline"))],
    ["a gateway error", async () => html("Bad gateway", 502)],
    ["not a page", async () => new Response("{}", { headers: { "content-type": "application/json" } })],
  ])("cannot tell when the answer is %s", async (_, fetch) => {
    running();
    vi.stubGlobal("fetch", fetch);
    expect(await checkForUpdate()).toBeNull();
  });
});
