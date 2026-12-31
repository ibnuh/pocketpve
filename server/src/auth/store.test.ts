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
  it("waits at shutdown for a save that nobody awaited", async () => {
    const store = await AuthStore.open(dir);
    store.data.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 1, lastCounter: 7 };
    void store.save();
    await store.flush();
    expect((await AuthStore.open(dir)).data.totp?.lastCounter).toBe(7);
  });

  it("starts empty without creating a file, and writes mode 600 on the first change", async () => {
    const store = await AuthStore.open(join(dir, "sub"));
    expect(store.data.passkeys).toEqual([]);
    expect(store.data.userId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await expect(stat(join(dir, "sub", AUTH_FILE))).rejects.toThrow();
    await commit(store, (d) => {
      d.passkeys.push(passkey);
      return () => {};
    });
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

  it("keeps who added a passkey, and refuses a damaged owner rather than dropping it", async () => {
    const owner = { sub: "user-1", email: "a@example.com", groups: ["admins"] };
    const write = (p: object) => writeFile(join(dir, AUTH_FILE), JSON.stringify({ version: 1, userId: "u", passkeys: [p], totp: null, recovery: null }));
    await write({ ...passkey, owner });
    expect((await AuthStore.open(dir)).data.passkeys[0]!.owner).toEqual(owner);
    await write(passkey);
    expect((await AuthStore.open(dir)).data.passkeys[0]).toEqual(passkey);
    await write({ ...passkey, owner, ownerConfirmedAt: 1234 });
    expect((await AuthStore.open(dir)).data.passkeys[0]!.ownerConfirmedAt).toBe(1234);
    await write({ ...passkey, owner: { sub: "" } });
    await expect(AuthStore.open(dir)).rejects.toThrow(/passkey 1 has a damaged owner/);
  });

  it("stores recovery codes only as given (hashes) and keeps the TOTP secret usable", async () => {
    const store = await AuthStore.open(dir);
    await commit(store, (d) => {
      d.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 2, lastCounter: 5 };
      d.recovery = { salt: "c2FsdA", hashes: ["h1", "h2"], createdAt: 2 };
      return () => {};
    });
    const text = await readFile(join(dir, AUTH_FILE), "utf8");
    expect(JSON.parse(text)).toMatchObject({ totp: { secret: "JBSWY3DPEHPK3PXP", lastCounter: 5 }, recovery: { hashes: ["h1", "h2"] } });
  });

  it("undoes a change in memory when it cannot be saved", async () => {
    const store = await AuthStore.open(dir);
    await chmod(dir, 0o500);
    try {
      await expect(
        commit(store, (d) => {
          d.passkeys.push(passkey);
          return () => void d.passkeys.pop();
        }),
      ).rejects.toThrow();
    } finally {
      await chmod(dir, 0o700);
    }
    expect(store.data.passkeys).toEqual([]);
  });

  it("keeps a code spent while a failing change was being saved, and the change queued after it", async () => {
    const store = await AuthStore.open(dir);
    store.data.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 2, lastCounter: 5 };
    store.data.recovery = { salt: "c2FsdA", hashes: ["h1", "h2"], createdAt: 2 };
    const save = store.save.bind(store);
    let calls = 0;
    store.save = async () => {
      if (++calls > 1) return save();
      // Meanwhile a sign-in spends both kinds of code.
      store.data.totp!.lastCounter = 9;
      store.data.recovery!.hashes.splice(0, 1);
      throw new Error("disk full");
    };
    const failing = commit(store, (d) => {
      const old = d.passkeys;
      d.passkeys = [...old, passkey];
      return () => void (d.passkeys = old);
    });
    const next = commit(store, (d) => {
      const old = d.passkeys;
      d.passkeys = [...old, { ...passkey, id: "cred2" }];
      return () => void (d.passkeys = old);
    });
    await expect(failing).rejects.toThrow("disk full");
    await next;
    expect(store.data.totp!.lastCounter).toBe(9);
    expect(store.data.recovery!.hashes).toEqual(["h2"]);
    expect(store.data.passkeys.map((p) => p.id)).toEqual(["cred2"]);
    expect((await AuthStore.open(dir)).data).toEqual(store.data);
  });
});
