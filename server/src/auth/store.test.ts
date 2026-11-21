import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commit } from "./kit.ts";
import { AUTH_FILE, AuthStore } from "./store.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pp-auth-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

const passkey = {
  id: "cred1",
  publicKey: "pk",
  counter: 0,
  transports: ["internal"],
  rpId: "pocket.example.dev",
  origin: "https://pocket.example.dev",
  name: "Phone",
  createdAt: 1,
  lastUsedAt: null,
  backedUp: true,
};

describe("AuthStore", () => {
  it("starts empty without creating a file, and writes mode 600 on the first change", async () => {
    const store = await AuthStore.open(join(dir, "sub"));
    expect(store.data.passkeys).toEqual([]);
    expect(store.data.userId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await expect(stat(join(dir, "sub", AUTH_FILE))).rejects.toThrow();
    await commit(store, (d) => void d.passkeys.push(passkey));
    const st = await stat(join(dir, "sub", AUTH_FILE));
    expect(st.mode & 0o777).toBe(0o600);
    const again = await AuthStore.open(join(dir, "sub"));
    expect(again.data).toEqual(store.data);
  });

  it("refuses a damaged file instead of starting without credentials", async () => {
    await writeFile(join(dir, AUTH_FILE), "{ nope");
    await expect(AuthStore.open(dir)).rejects.toThrow(/not valid JSON.*delete it/);
    await writeFile(join(dir, AUTH_FILE), JSON.stringify({ version: 1, userId: "u", passkeys: [{ id: "x" }], totp: null, recovery: null }));
    await expect(AuthStore.open(dir)).rejects.toThrow(/passkey 1 is incomplete/);
    await writeFile(join(dir, AUTH_FILE), JSON.stringify({ version: 2 }));
    await expect(AuthStore.open(dir)).rejects.toThrow(/unknown version/);
  });

  it("stores recovery codes only as given (hashes) and keeps the TOTP secret usable", async () => {
    const store = await AuthStore.open(dir);
    await commit(store, (d) => {
      d.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 2, lastCounter: 5 };
      d.recovery = { salt: "c2FsdA", hashes: ["h1", "h2"], createdAt: 2 };
    });
    const text = await readFile(join(dir, AUTH_FILE), "utf8");
    expect(JSON.parse(text)).toMatchObject({ totp: { secret: "JBSWY3DPEHPK3PXP", lastCounter: 5 }, recovery: { hashes: ["h1", "h2"] } });
  });

  it("undoes a change in memory when it cannot be saved", async () => {
    const store = await AuthStore.open(dir);
    await chmod(dir, 0o500);
    try {
      await expect(commit(store, (d) => void d.passkeys.push(passkey))).rejects.toThrow();
    } finally {
      await chmod(dir, 0o700);
    }
    expect(store.data.passkeys).toEqual([]);
  });
});
