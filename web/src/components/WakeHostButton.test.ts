import { describe, expect, it } from "vitest";
import { wakeLine } from "./WakeHostButton.tsx";

describe("wakeLine", () => {
  it("says the same from one second to the next, with the countdown apart", () => {
    const state = { phase: "waiting" as const, startedAt: 0 };
    const first = wakeLine(state, 1_000);
    const later = wakeLine(state, 61_000);
    expect(first).toEqual({ say: "Packet sent. Waiting for the host…", left: "2:59" });
    expect(later).toEqual({ say: first!.say, left: "1:59" });
  });
});
