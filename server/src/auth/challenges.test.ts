import { describe, expect, it } from "vitest";
import { ChallengeStore, clientChallenge } from "./challenges.ts";

const now = 1_800_000_000_000;

describe("ChallengeStore", () => {
  it("hands each challenge out once", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "login", "pocket.example.dev", "https://pocket.example.dev", now);
    expect(s.take("c1", "login", "pocket.example.dev", now + 1000)).toMatchObject({ origin: "https://pocket.example.dev" });
    expect(s.take("c1", "login", "pocket.example.dev", now + 1000)).toBeNull();
  });

  it("expires challenges", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "login", "a.test", "https://a.test", now);
    expect(s.take("c1", "login", "a.test", now + 60_000)).toBeNull();
  });

  it("binds a challenge to its kind and relying party, and burns it on a wrong use", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "register", "a.test", "https://a.test", now);
    expect(s.take("c1", "login", "a.test", now)).toBeNull();
    expect(s.take("c1", "register", "a.test", now)).toBeNull();
    s.add("c2", "login", "a.test", "https://a.test", now);
    expect(s.take("c2", "login", "b.test", now)).toBeNull();
    expect(s.take("c2", "login", "a.test", now)).toBeNull();
  });

  it("stays bounded: expired entries are swept and the oldest give way", () => {
    const s = new ChallengeStore(60_000, 3);
    for (let i = 0; i < 3; i++) s.add(`old${i}`, "login", "a.test", "https://a.test", now);
    s.add("new", "login", "a.test", "https://a.test", now + 120_000);
    expect(s.size).toBe(1);
    for (let i = 0; i < 5; i++) s.add(`n${i}`, "login", "a.test", "https://a.test", now + 120_000);
    expect(s.size).toBe(3);
    expect(s.take("n0", "login", "a.test", now + 120_000)).toBeNull();
    expect(s.take("n4", "login", "a.test", now + 120_000)).not.toBeNull();
  });

  it("keeps unlock and register challenges when login challenges flood the store", () => {
    const s = new ChallengeStore(60_000, 3);
    s.add("unlock1", "unlock", "a.test", "https://a.test", now);
    s.add("reg1", "register", "a.test", "https://a.test", now);
    for (let i = 0; i < 100; i++) s.add(`flood${i}`, "login", "a.test", "https://a.test", now);
    expect(s.size).toBe(5);
    expect(s.take("unlock1", "unlock", "a.test", now)).not.toBeNull();
    expect(s.take("reg1", "register", "a.test", now)).not.toBeNull();
    expect(s.take("flood0", "login", "a.test", now)).toBeNull();
    expect(s.take("flood99", "login", "a.test", now)).not.toBeNull();
  });
});

describe("clientChallenge", () => {
  it("reads the challenge out of clientDataJSON", () => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: "abc" })).toString("base64url");
    expect(clientChallenge({ response: { clientDataJSON } })).toBe("abc");
    expect(clientChallenge({ response: { clientDataJSON: "!!" } })).toBeNull();
    expect(clientChallenge(null)).toBeNull();
    expect(clientChallenge({ response: {} })).toBeNull();
  });
});
