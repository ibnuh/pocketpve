import { afterEach, describe, expect, it } from "vitest";
import { dropDraft, forgetDrafts, hasDraft, keepDraft, readDraft } from "./drafts.ts";
import { forgetHosts } from "./host-memory.ts";

afterEach(forgetDrafts);

describe("form drafts", () => {
  it("keeps each form apart and drops one", () => {
    keepDraft("ct", "hostname", "web");
    expect(readDraft("ct", "hostname")).toBe("web");
    expect(hasDraft("vm")).toBe(false);
    dropDraft("ct");
    expect(hasDraft("ct")).toBe(false);
  });

  it("goes with the rest on sign-out and app lock", () => {
    keepDraft("vm", "name", "web");
    forgetHosts();
    expect(hasDraft("vm")).toBe(false);
  });
});
