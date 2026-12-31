import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_TTL_S } from "../session.ts";
import { MAX_REVOKED, SESSIONS_FILE, Sessions } from "./sessions.ts";

const SECRET = "0123456789abcdef".repeat(3);
const NOW = Math.floor(Date.now() / 1000);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pp-sessions-"));
});
afterEach(async () => {
  // Retries: noteLock saves in the background, so a file may still land here while this deletes.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

const cookie = (s: Sessions, sid: string, now = NOW) => s.sign({ method: "password", sid }, now);

describe("Sessions", () => {
  it("remembers across a restart what was ended, in a file of mode 600", async () => {
    const first = await Sessions.open(join(dir, "sub"), SECRET);
    await expect(stat(join(dir, "sub", SESSIONS_FILE))).rejects.toThrow();
    const [gone, old, kept] = [cookie(first, "gone", NOW + 5), cookie(first, "old"), cookie(first, "kept", NOW + 5)];
    await first.revoke("gone", NOW);
    await first.endOthers("none", NOW);
    expect((await stat(join(dir, "sub", SESSIONS_FILE))).mode & 0o777).toBe(0o600);
    const again = await Sessions.open(join(dir, "sub"), SECRET);
    expect(again.verify(gone, NOW + 5)).toBeNull();
    expect(again.verify(old, NOW + 5)).toBeNull();
    expect(again.verify(kept, NOW + 5)).not.toBeNull();
  });

  it("waits at shutdown for a save that nobody awaited", async () => {
    const first = await Sessions.open(dir, SECRET);
    first.noteLock("phone", true, NOW);
    await first.flush();
    expect((await Sessions.open(dir, SECRET)).lockInUse(NOW)).toBe(true);
  });

  it("refuses a damaged file instead of letting signed-out cookies back in", async () => {
    for (const text of ["{ nope", "null", '{"version":2,"othersBefore":0,"revoked":[]}', '{"version":1,"othersBefore":0,"revoked":[["a"]],"locks":[]}', '{"version":1,"othersBefore":0,"revoked":[]}']) {
      await writeFile(join(dir, SESSIONS_FILE), text);
      await expect(Sessions.open(dir, SECRET)).rejects.toThrow(/damaged.*delete it/);
    }
  });

  it("keeps a sign-out in memory when it cannot be saved", async () => {
    const sessions = await Sessions.open(dir, SECRET);
    const token = cookie(sessions, "a");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await chmod(dir, 0o500);
    try {
      await sessions.revoke("a", NOW);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      await chmod(dir, 0o700);
      warn.mockRestore();
    }
    expect(sessions.verify(token, NOW)).toBeNull();
  });

  it("forgets ids once no cookie of theirs can exist, and the oldest past the cap", () => {
    const sessions = Sessions.memory(SECRET);
    void sessions.revoke("first", NOW);
    for (let i = 0; i < MAX_REVOKED; i++) void sessions.revoke(`s${i}`, NOW + 1);
    expect(sessions.size).toBe(MAX_REVOKED);
    expect(sessions.verify(cookie(sessions, "first"), NOW)).not.toBeNull();
    void sessions.revoke("late", NOW + SESSION_TTL_S + 3600);
    expect(sessions.size).toBe(1);
  });

  it("remembers across a restart that a session had the app lock on, until it is off or expired", async () => {
    const first = await Sessions.open(dir, SECRET);
    expect(first.lockInUse(NOW)).toBe(false);
    first.noteLock("phone", true, NOW);
    // Signing out does not change it: the lock belongs to the device.
    await first.revoke("phone", NOW);
    const again = await Sessions.open(dir, SECRET);
    expect(again.lockInUse(NOW)).toBe(true);
    expect(again.lockInUse(NOW + SESSION_TTL_S + 61)).toBe(false);
    first.noteLock("phone", false, NOW);
    expect(first.lockInUse(NOW)).toBe(false);
    // Saves run one after another: after this one, none is left to make the folder again.
    await first.revoke("phone", NOW);
  });

  it("does not refuse every sign-in after the clock was set back", () => {
    const sessions = Sessions.memory(SECRET);
    void sessions.endOthers("none", NOW + 1_000_000);
    expect(sessions.verify(cookie(sessions, "a"), NOW)).not.toBeNull();
  });
});
