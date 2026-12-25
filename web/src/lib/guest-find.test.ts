import { QueryClient, QueryObserver, environmentManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_AGAIN_MS, addressesQuery } from "./guest-find.ts";

const PARTIAL = { guests: [], partial: true };
const COMPLETE = { guests: [] };

/** An open search for an address, answered with `answers` in turn (the last one from then on). */
function search(answers: object[]) {
  const asked = vi.fn(async () => Response.json(answers[Math.min(asked.mock.calls.length, answers.length) - 1]));
  vi.stubGlobal("fetch", asked);
  const client = new QueryClient();
  const observer = new QueryObserver(client, addressesQuery(true, ASK_AGAIN_MS));
  const close = observer.subscribe(() => {});
  return { asked, observer, close };
}

describe("addressesQuery", () => {
  beforeEach(() => {
    environmentManager.setIsServer(() => false); // without a window, nothing would ever ask again
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks again while the answer is partial, and stops once it is complete", async () => {
    const { asked, close } = search([PARTIAL, PARTIAL, COMPLETE]);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS - 100);
    expect(asked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
    expect(asked).toHaveBeenCalledTimes(3);
    close();
  });

  it("stops when the search closes, turns to something else or has asked long enough", async () => {
    for (const end of [
      (s: ReturnType<typeof search>) => s.close(),
      (s: ReturnType<typeof search>) => s.observer.setOptions(addressesQuery(false, false)),
      (s: ReturnType<typeof search>) => s.observer.setOptions(addressesQuery(true, false)),
    ]) {
      const s = search([PARTIAL]);
      await vi.advanceTimersByTimeAsync(2.5 * ASK_AGAIN_MS);
      const before = s.asked.mock.calls.length;
      expect(before).toBeGreaterThan(1);
      end(s);
      await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
      expect(s.asked).toHaveBeenCalledTimes(before);
      s.close();
    }
  });
});
