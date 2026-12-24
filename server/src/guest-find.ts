/**
 * `GET /api/guests/find`: the guests of every configured host, for the search.
 *
 * The guests come from the shared read cache the overview fills (cluster/resources). A host that
 * is known to be down is left out at once and tried again in the background. With addresses,
 * running guests are asked for theirs a few at a time per host; each answer, a refusal or a
 * silent agent too, is kept for ADDRESS_TTL_MS, and an answer that takes longer than
 * ADDRESS_WAIT_MS goes out with what there is (the rest keeps arriving for the next one).
 */
import { reachableAddresses } from "./addresses.ts";
import { PveError, type Pve } from "./pve.ts";

export const HOST_WAIT_MS = 1500;
export const ADDRESS_WAIT_MS = 4000;
export const ADDRESS_TTL_MS = 5 * 60_000;
/** How old a cluster/resources answer may be: names and addresses change rarely. */
const RESOURCES_MAX_AGE_MS = 10_000;
const READ_TIMEOUT_MS = 5000;
/** Address reads at a time per host (pveproxy has three workers). */
const ADDRESS_CONCURRENCY = 2;

export interface FindSource {
  id: string;
  pve: Pve;
}

export interface FoundGuest {
  host: string;
  type: "qemu" | "lxc";
  vmid: number;
  name?: string;
  status: string;
  node: string;
  tags?: string;
  template: boolean;
  /** Only when asked for, and only for running guests that answered. */
  addresses?: string[];
}

export interface GuestFindResult {
  guests: FoundGuest[];
  /** Hosts that did not answer: their guests are not listed. */
  unanswered?: string[];
  /** Some addresses were not read in time. */
  partial?: boolean;
}

export interface GuestFindDeps {
  hosts: readonly FindSource[];
  /** When somebody else last found a host down (the overview), if it still holds it to be. */
  downSince?: (id: string) => number | undefined;
  now?: () => number;
  hostWaitMs?: number;
  addressWaitMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Resolves with `p`, or with `fallback` after `ms`. `p` keeps running. */
async function atMost<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<F>((resolve) => (timer = setTimeout(() => resolve(fallback), ms).unref()));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

function limiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active < limit) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await work();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

function guestsOf(host: string, data: unknown): FoundGuest[] {
  const out: FoundGuest[] = [];
  for (const r of Array.isArray(data) ? data.filter(isRecord) : []) {
    if ((r.type !== "qemu" && r.type !== "lxc") || typeof r.vmid !== "number") continue;
    out.push({
      host,
      type: r.type,
      vmid: r.vmid,
      ...(typeof r.name === "string" ? { name: r.name } : {}),
      status: typeof r.status === "string" ? r.status : "unknown",
      node: typeof r.node === "string" ? r.node : "",
      ...(typeof r.tags === "string" && r.tags ? { tags: r.tags } : {}),
      template: Number(r.template) === 1,
    });
  }
  return out;
}

export function createGuestFind({ hosts, downSince = () => undefined, now = Date.now, hostWaitMs = HOST_WAIT_MS, addressWaitMs = ADDRESS_WAIT_MS }: GuestFindDeps) {
  /** Host id -> whether it answered the last read here, and when. */
  const seen = new Map<string, { at: number; ok: boolean }>();
  const limits = new Map(hosts.map((h) => [h.id, limiter(ADDRESS_CONCURRENCY)]));
  /** `<host>/<type>/<vmid>` -> the addresses (none after a failure) and when they were read. */
  const known = new Map<string, { at: number; addresses: string[] }>();
  const reading = new Map<string, Promise<void>>();

  function isDown(id: string): boolean {
    const mine = seen.get(id);
    const theirs = downSince(id);
    if (theirs !== undefined && (!mine || theirs >= mine.at)) return true;
    return mine?.ok === false;
  }

  async function readGuests(source: FindSource): Promise<FoundGuest[] | null> {
    try {
      const { data } = await source.pve.request("GET", "cluster/resources", { timeoutMs: READ_TIMEOUT_MS, maxAgeMs: RESOURCES_MAX_AGE_MS });
      seen.set(source.id, { at: now(), ok: true });
      return guestsOf(source.id, data);
    } catch {
      seen.set(source.id, { at: now(), ok: false });
      return null;
    }
  }

  /** Null when the host is down or does not answer in time. */
  async function guestsNow(source: FindSource): Promise<FoundGuest[] | null> {
    const down = isDown(source.id);
    const read = readGuests(source);
    if (down) return null;
    const guests = await atMost(read, hostWaitMs, undefined);
    if (guests === undefined) seen.set(source.id, { at: now(), ok: false });
    return guests ?? null;
  }

  /** The read that is under way for this guest, a new one when the last answer is old, else nothing. */
  function lookUp(source: FindSource, g: FoundGuest, key: string): Promise<void> | undefined {
    const running = reading.get(key);
    if (running) return running;
    const hit = known.get(key);
    if (hit && now() - hit.at < ADDRESS_TTL_MS) return undefined;
    const path = `nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/${g.type === "lxc" ? "interfaces" : "agent/network-get-interfaces"}`;
    const read = limits
      .get(source.id)!(() => source.pve.request("GET", path, { timeoutMs: READ_TIMEOUT_MS }))
      .then(({ data }) => reachableAddresses(data))
      // Also a reply that cannot be read: one guest must not fail the search for the others.
      // A host that was not reached says nothing about the guest.
      .catch((e: unknown) => (e instanceof PveError && e.code === "unreachable" ? null : []))
      .then((addresses) => void (addresses && known.set(key, { at: now(), addresses })))
      .finally(() => reading.delete(key));
    reading.set(key, read);
    return read;
  }

  return {
    async read(withAddresses: boolean): Promise<GuestFindResult> {
      const perHost = await Promise.all(hosts.map(async (source) => ({ source, guests: await guestsNow(source) })));
      const guests = perHost.flatMap((h) => h.guests ?? []);
      const silent = perHost.filter((h) => !h.guests).map((h) => h.source.id);
      const result: GuestFindResult = silent.length ? { guests, unanswered: silent } : { guests };
      if (!withAddresses) return result;
      const running = perHost.flatMap(({ source, guests }) =>
        (guests ?? []).filter((g) => g.status === "running" && !g.template).map((g) => ({ source, g, key: `${source.id}/${g.type}/${g.vmid}` })),
      );
      // Containers first: they answer at once, while a silent agent holds its turn until the time out.
      running.sort((a, b) => Number(a.g.type === "qemu") - Number(b.g.type === "qemu"));
      const pending = running.flatMap(({ source, g, key }) => lookUp(source, g, key) ?? []);
      const complete = await atMost(Promise.all(pending).then(() => true), addressWaitMs, false);
      for (const { g, key } of running) {
        const addresses = known.get(key)?.addresses;
        if (addresses?.length) g.addresses = addresses;
      }
      return complete ? result : { ...result, partial: true };
    },
  };
}
