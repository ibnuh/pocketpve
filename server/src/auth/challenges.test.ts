import { describe, expect, it } from "vitest";
import { CHALLENGES_PER_OWNER, ChallengeStore, clientChallenge } from "./challenges.ts";

const now = 1_800_000_000_000;

describe("ChallengeStore", () => {
  it("hands each challenge out once", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "unlock", "pocket.example.dev", "https://pocket.example.dev", now, "s1");
    expect(s.take("c1", "unlock", "pocket.example.dev", "s1", now + 1000)).toMatchObject({ origin: "https://pocket.example.dev" });
    expect(s.take("c1", "unlock", "pocket.example.dev", "s1", now + 1000)).toBeNull();
  });

  it("expires challenges", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "unlock", "a.test", "https://a.test", now, "s1");
    expect(s.take("c1", "unlock", "a.test", "s1", now + 60_000)).toBeNull();
  });

  it("binds a challenge to its kind and relying party, and burns it on a wrong use", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "register", "a.test", "https://a.test", now, "s1");
    expect(s.take("c1", "unlock", "a.test", "s1", now)).toBeNull();
    expect(s.take("c1", "register", "a.test", "s1", now)).toBeNull();
    s.add("c2", "unlock", "a.test", "https://a.test", now, "s1");
    expect(s.take("c2", "unlock", "b.test", "s1", now)).toBeNull();
    expect(s.take("c2", "unlock", "a.test", "s1", now)).toBeNull();
  });

  it("binds a challenge to the session that asked", () => {
    const s = new ChallengeStore(60_000);
    s.add("c1", "unlock", "a.test", "https://a.test", now, "s1");
    expect(s.take("c1", "unlock", "a.test", "s2", now)).toBeNull();
  });

  it("keeps a few per session: asking for many does not push out another session's", () => {
    const s = new ChallengeStore(60_000, 10);
    const add = (c: string, owner: string) => s.add(c, "unlock", "a.test", "https://a.test", now, owner);
    add("mine", "owner");
    for (let i = 0; i < 100; i++) add(`n${i}`, "other");
    expect(s.size).toBe(1 + CHALLENGES_PER_OWNER);
    expect(s.take("mine", "unlock", "a.test", "owner", now)).not.toBeNull();
    // The session's own oldest went first.
    expect(s.take(`n${99 - CHALLENGES_PER_OWNER}`, "unlock", "a.test", "other", now)).toBeNull();
    expect(s.take(`n${100 - CHALLENGES_PER_OWNER}`, "unlock", "a.test", "other", now)).not.toBeNull();
  });

  it("stays bounded: expired entries are swept and the oldest give way", () => {
    const s = new ChallengeStore(60_000, 3);
    for (let i = 0; i < 3; i++) s.add(`old${i}`, "unlock", "a.test", "https://a.test", now, "s1");
    s.add("new", "unlock", "a.test", "https://a.test", now + 120_000, "s1");
    expect(s.size).toBe(1);
    for (let i = 0; i < 5; i++) s.add(`n${i}`, "unlock", "a.test", "https://a.test", now + 120_000, "s1");
    expect(s.size).toBe(3);
    expect(s.take("n0", "unlock", "a.test", "s1", now + 120_000)).toBeNull();
    expect(s.take("n4", "unlock", "a.test", "s1", now + 120_000)).not.toBeNull();
  });
});

describe("sign-in challenges", () => {
  const rp = ["a.test", "https://a.test"] as const;
  const issue = (s: ChallengeStore, at = now) => s.issueLogin(...rp, at).toString("base64url");

  it("stay good however many others are asked for, and none is stored", () => {
    const s = new ChallengeStore(60_000, 3);
    const mine = issue(s);
    for (let i = 0; i < 5000; i++) issue(s);
    expect(s.size).toBe(0);
    expect(s.checkLogin(mine, ...rp, now + 1000)).toBe(true);
  });

  it("work once, after they are used", () => {
    const s = new ChallengeStore(60_000);
    const c = issue(s);
    expect(s.checkLogin(c, ...rp, now)).toBe(true);
    expect(s.useLogin(c, now)).toBe(true);
    expect(s.useLogin(c, now)).toBe(false);
    expect(s.checkLogin(c, ...rp, now)).toBe(false);
  });

  it("expire, and hold only for the relying party and server they were made for", () => {
    const s = new ChallengeStore(60_000);
    const c = issue(s);
    expect(s.checkLogin(c, ...rp, now + 60_000)).toBe(false);
    expect(s.useLogin(c, now + 60_000)).toBe(false);
    expect(s.checkLogin(c, "b.test", "https://a.test", now)).toBe(false);
    expect(s.checkLogin(c, "a.test", "https://a.test:8443", now)).toBe(false);
    expect(new ChallengeStore(60_000).checkLogin(c, ...rp, now)).toBe(false);
    const bytes = Buffer.from(c, "base64url");
    for (const i of [0, 39, bytes.length - 1]) {
      const changed = Buffer.from(bytes);
      changed[i]! ^= 1;
      expect(s.checkLogin(changed.toString("base64url"), ...rp, now)).toBe(false);
    }
    expect(s.checkLogin(`${c}=`, ...rp, now)).toBe(false);
    expect(s.checkLogin("made-up", ...rp, now)).toBe(false);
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
