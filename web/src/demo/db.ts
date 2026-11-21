/** Where the demo keeps its state between visits: one IndexedDB record, or memory when the
 *  browser refuses storage (private windows, blocked site data). Never throws. */

export interface StateStore {
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
  clear(): Promise<void>;
  /** "indexeddb" or "memory" (shown in Settings). */
  readonly kind: string;
}

const DB = "pocketpve-demo";
const STORE = "state";
const KEY = "world";

export function memoryStore(): StateStore {
  let value: unknown;
  return {
    kind: "memory",
    load: async () => (value === undefined ? undefined : structuredClone(value)),
    save: async (v) => {
      value = structuredClone(v);
    },
    clear: async () => {
      value = undefined;
    },
  };
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function open(timeoutMs: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("IndexedDB open timed out")), timeoutMs);
    let r: IDBOpenDBRequest;
    try {
      r = indexedDB.open(DB, 1);
    } catch (e) {
      clearTimeout(timer);
      reject(e instanceof Error ? e : new Error("IndexedDB unavailable"));
      return;
    }
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => {
      clearTimeout(timer);
      resolve(r.result);
    };
    r.onerror = () => {
      clearTimeout(timer);
      reject(r.error ?? new Error("IndexedDB open failed"));
    };
    r.onblocked = () => {
      clearTimeout(timer);
      reject(new Error("IndexedDB blocked"));
    };
  });
}

/** IndexedDB when it opens within `timeoutMs`, else memory. */
export async function openStore(timeoutMs = 1500): Promise<StateStore> {
  if (typeof indexedDB === "undefined") return memoryStore();
  let db: IDBDatabase;
  try {
    db = await open(timeoutMs);
  } catch {
    return memoryStore();
  }
  const fallback = memoryStore();
  let broken = false;
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = db.transaction(STORE, mode);
    const result = await req(fn(tx.objectStore(STORE)));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    return result;
  };
  return {
    get kind() {
      return broken ? "memory" : "indexeddb";
    },
    async load() {
      if (broken) return fallback.load();
      try {
        return await run("readonly", (s) => s.get(KEY));
      } catch {
        broken = true;
        return undefined;
      }
    },
    async save(value) {
      if (broken) return fallback.save(value);
      try {
        await run("readwrite", (s) => s.put(value, KEY));
      } catch {
        broken = true;
        await fallback.save(value);
      }
    },
    async clear() {
      await fallback.clear();
      if (broken) return;
      try {
        await run("readwrite", (s) => s.delete(KEY));
      } catch {
        broken = true;
      }
    },
  };
}
