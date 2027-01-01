import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkForUpdate, watchForUpdate } from "./sw.ts";
import { toast } from "./toast.ts";

vi.mock("./toast.ts", () => ({ toast: vi.fn() }));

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

describe("watchForUpdate", () => {
  const MINUTE = 60_000;
  let visible: string;
  let pathname: string;
  let served: string | null;
  let show: () => void;
  const fetch = vi.fn(async () => (served === null ? Promise.reject(new TypeError("offline")) : html(`<script src="/assets/${served}.js"></script>`)));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(toast).mockClear();
    fetch.mockClear();
    [visible, pathname, served] = ["visible", "/", "a"];
    vi.stubGlobal("document", {
      querySelectorAll: () => [{ src: "https://app.test/assets/a.js" }],
      get visibilityState() {
        return visible;
      },
      addEventListener: (_: string, fn: () => void) => (show = fn),
    });
    vi.stubGlobal("window", { location: { get pathname() { return pathname; } } });
    vi.stubGlobal("fetch", fetch);
    watchForUpdate();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks once an hour, and offers a new build once a day", async () => {
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(121 * MINUTE);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(toast).not.toHaveBeenCalled();
    served = "b";
    await vi.advanceTimersByTimeAsync(23 * 60 * MINUTE);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("waits while hidden or on a console, then looks as soon as the app is back", async () => {
    served = "b";
    visible = "hidden";
    await vi.advanceTimersByTimeAsync(300 * MINUTE);
    [visible, pathname] = ["visible", "/console/lxc/1"];
    show();
    expect(fetch).not.toHaveBeenCalled();
    pathname = "/";
    show();
    await vi.advanceTimersByTimeAsync(0);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("tries again in minutes when the server did not answer", async () => {
    served = null;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    served = "b";
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
