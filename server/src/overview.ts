/**
 * `GET /api/overview`: a compact summary of every configured host, for the "All hosts" Home.
 *
 * Every host is read in parallel under one deadline (OVERVIEW_TIMEOUT_MS): cluster/resources
 * first, then the node status, the reboot-required check and the `onboot` flag of stopped
 * guests (read in the background, waited for only briefly). A host that fails or misses the
 * deadline is `{ ok: false, error }`. It is remembered as down and retried in the background from
 * then on, so a powered-off host does not make every answer wait for the deadline. The whole
 * answer is cached for OVERVIEW_TTL_MS and concurrent calls share one run, so many open phones cost one round of requests.
 */
import { atMost } from "./guest-find.ts";
import { createLimit } from "./limit.ts";
import { PveError, TOGETHER, type Pve } from "./pve.ts";
import type { RebootStatus } from "./reboot.ts";
import { activeStorages, soonestFull, type StorageForecasts } from "./forecast-service.ts";

export const OVERVIEW_TIMEOUT_MS = 3000;
export const OVERVIEW_TTL_MS = 5000;
/** A "down" result older than this is from before anyone was looking: the retry gets a short grace. */
export const STALE_DOWN_MS = 15_000;
/**
 * How long a build waits in total for such a retry to hear from its host before it answers with
 * the old result. A host that answers in that time is waited for like any other.
 */
export const DOWN_GRACE_MS = 150;
/**
 * cluster/resources and the node status are read through the host's shared read cache and
 * may be this old: an answer the alert checker or a phone on the host's Home got a moment ago
 * is reused instead of asking PVE again.
 */
export const SHARED_MAX_AGE_MS = 2500;
/** `onboot` only changes when someone edits the guest, so it is read far less often. */
export const ONBOOT_TTL_MS = 60_000;
/** How long an answer waits for `onboot` reads; they go on behind it. */
export const ONBOOT_WAIT_MS = 250;
/** A flag older than this (nobody looked, or its reads fail) no longer proves that a guest is not set to start at boot. */
export const ONBOOT_MAX_AGE_MS = 5 * 60_000;
/** Storages fuller than this are listed on the host card. */
export const STORAGE_FULL = 0.85;
/** Config reads at a time for the hosts of a cluster (pveproxy has three workers). */
const ONBOOT_CONCURRENCY = 3;
/** Open alerts sent per host (the count is always complete). */
const MAX_ALERTS = 10;

/** What the overview needs of a host (a subset of `Host` in hosts.ts). */
export interface OverviewSource {
  id: string;
  name: string;
  pve: Pve;
  /** `peek` gives the last answer at any age (null when none), without reading anything. */
  rebootRequired: { read(): Promise<RebootStatus>; peek?(): RebootStatus | null };
  /** Set when the host has Wake-on-LAN (`Host.wake`); only its presence is reported. */
  wake?: unknown;
}

/** The alert fields the overview passes on (see `Alerts.list()`). */
export interface OverviewAlertInput {
  id: string;
  rule: string;
  severity: "warning" | "critical";
  title: string;
  url: string;
  host: string;
  firstSeen: number;
}

export interface OverviewGuest {
  type: "qemu" | "lxc";
  vmid: number;
  name?: string;
  status: string;
  cpu?: number;
  mem?: number;
  maxmem?: number;
}

export interface OverviewUsage {
  used: number;
  total: number;
}

export interface OverviewHostOk {
  id: string;
  name: string;
  ok: true;
  node: string | null;
  /** Node CPU, 0..1. */
  cpu: number | null;
  mem: OverviewUsage | null;
  rootfs: OverviewUsage | null;
  uptime: number | null;
  guests: { running: number; total: number };
  /** Nodes of the host's cluster (total 1 on a standalone node). */
  nodes: { online: number; total: number };
  /** Non-template guests, for favourites. */
  guestList: OverviewGuest[];
  /** Null when the alerts service is off. */
  alerts: { open: number; critical: number; items: Pick<OverviewAlertInput, "id" | "rule" | "severity" | "title" | "url" | "firstSeen">[] } | null;
  /** Null when unknown (no answer in time). */
  rebootRequired: boolean | null;
  storages: { storage: string; node: string; used: number; total: number }[];
  /** Stopped guests set to start at boot, without an open "stopped unexpectedly" alert. Null when none is known and not every config has been read: never an empty list then. */
  stoppedOnboot: { type: "qemu" | "lxc"; vmid: number; name?: string }[] | null;
  /** The growing storage that fills up first, from the hourly forecast cache; null when none grows or nothing is cached yet. */
  soonestFull: OverviewForecast | null;
}

export interface OverviewForecast {
  storage: string;
  node: string;
  /** Days until 100 % at the current rate, and that date (epoch seconds). */
  daysTo100: number;
  full100At: number | null;
  bytesPerDay: number | null;
}

export interface OverviewHostDown {
  id: string;
  name: string;
  ok: false;
  error: string;
  /** Proxmox gave no answer at all (switched off, unreachable), as opposed to refusing. */
  noAnswer?: boolean;
  /** Wake-on-LAN is configured, so the app can offer "Wake host" (`POST /api/hosts/:id/wake`). */
  wol: boolean;
  /** Open alerts still known for the host (the checker keeps them). */
  alerts: OverviewHostOk["alerts"];
}

export type OverviewHost = OverviewHostOk | OverviewHostDown;

export interface Overview {
  generatedAt: number;
  hosts: OverviewHost[];
}

type Failure = { error: string; noAnswer?: boolean };

export interface OverviewDeps {
  hosts: readonly OverviewSource[];
  /** Alerts that need attention (`open` of `Alerts.list()`: not acknowledged, not snoozed) of every host, or null when alerts are off. */
  openAlerts?: () => OverviewAlertInput[] | null;
  /**
   * Guests (`<host>/<type>/<vmid>`) whose stop is already handled in the alerts: an
   * acknowledged or snoozed "stopped unexpectedly" alert, or a mute. They are not listed as
   * stopped start-at-boot guests either.
   */
  handledGuests?: () => ReadonlySet<string>;
  /** Storage forecasts: only the cache is read; a refresh runs in the background. */
  forecasts?: StorageForecasts;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  graceMs?: number;
  onbootWaitMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

class Deadline extends Error {}

/** `p`, or a rejection with Deadline once `signal` fires. The work itself keeps running (and fills caches). */
function until<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Deadline());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Deadline());
    signal.addEventListener("abort", stop, { once: true });
    p.then(
      (v) => (signal.removeEventListener("abort", stop), resolve(v)),
      (e: unknown) => (signal.removeEventListener("abort", stop), reject(e)),
    );
  });
}

const usage = (used: unknown, total: unknown): OverviewUsage | null => {
  const u = num(used);
  const t = num(total);
  return u !== undefined && t !== undefined && t > 0 ? { used: u, total: t } : null;
};

/** Pure part of a host summary: cluster/resources and node status into the card's numbers. */
export function summarize(
  source: Pick<OverviewSource, "id" | "name">,
  resources: unknown,
  nodeName: string | null,
  status: unknown,
): Omit<OverviewHostOk, "alerts" | "rebootRequired" | "stoppedOnboot" | "soonestFull"> {
  const list = Array.isArray(resources) ? resources.filter(isRecord) : [];
  const nodes = list.filter((r) => r.type === "node" && typeof r.node === "string");
  const nodeEntry = nodes.find((r) => r.node === nodeName) ?? nodes[0];
  const node = nodeName ?? (nodeEntry ? String(nodeEntry.node) : null);
  const s = isRecord(status) ? status : {};
  const mem = isRecord(s.memory) ? s.memory : {};
  const rootfs = isRecord(s.rootfs) ? s.rootfs : {};

  const guestList: OverviewGuest[] = [];
  for (const r of list) {
    if ((r.type !== "qemu" && r.type !== "lxc") || typeof r.vmid !== "number" || Number(r.template) === 1) continue;
    const g: OverviewGuest = { type: r.type, vmid: r.vmid, status: typeof r.status === "string" ? r.status : "unknown" };
    if (typeof r.name === "string") g.name = r.name;
    const cpu = num(r.cpu);
    const m = num(r.mem);
    const maxmem = num(r.maxmem);
    if (cpu !== undefined) g.cpu = cpu;
    if (m !== undefined) g.mem = m;
    if (maxmem !== undefined) g.maxmem = maxmem;
    guestList.push(g);
  }
  guestList.sort((a, b) => a.vmid - b.vmid);

  const storages = list
    .filter((r) => r.type === "storage" && typeof r.storage === "string")
    .map((r) => ({ storage: String(r.storage), node: String(r.node ?? ""), used: num(r.disk) ?? 0, total: num(r.maxdisk) ?? 0 }))
    .filter((st) => st.total > 0 && st.used / st.total > STORAGE_FULL)
    .sort((a, b) => b.used / b.total - a.used / a.total);

  // nodes/<node>/status reports cpu 0 until pvestatd has two samples: take the resources value then.
  const statusCpu = num(s.cpu);
  const cpu = (statusCpu || num(nodeEntry?.cpu) || statusCpu) ?? null;
  return {
    id: source.id,
    name: source.name,
    ok: true,
    node,
    cpu,
    mem: usage(mem.used, mem.total) ?? usage(nodeEntry?.mem, nodeEntry?.maxmem),
    rootfs: usage(rootfs.used, rootfs.total) ?? usage(nodeEntry?.disk, nodeEntry?.maxdisk),
    uptime: num(s.uptime) ?? num(nodeEntry?.uptime) ?? null,
    guests: { running: guestList.filter((g) => g.status === "running").length, total: guestList.length },
    nodes: { online: nodes.filter((r) => r.status === "online").length, total: nodes.length },
    guestList,
    storages,
  };
}

function alertSummary(all: OverviewAlertInput[] | null, hostId: string): OverviewHostOk["alerts"] {
  if (!all) return null;
  const mine = all
    .filter((a) => a.host === hostId)
    .sort((a, b) => (a.severity === b.severity ? b.firstSeen - a.firstSeen : a.severity === "critical" ? -1 : 1));
  return {
    open: mine.length,
    critical: mine.filter((a) => a.severity === "critical").length,
    items: mine.slice(0, MAX_ALERTS).map(({ id, rule, severity, title, url, firstSeen }) => ({ id, rule, severity, title, url, firstSeen })),
  };
}

const downEntry = (source: OverviewSource, { error, noAnswer }: Failure, alerts: OverviewAlertInput[] | null): OverviewHostDown => ({
  id: source.id,
  name: source.name,
  ok: false,
  error,
  ...(noAnswer ? { noAnswer } : {}),
  wol: !!source.wake,
  alerts: alertSummary(alerts, source.id),
});

export function createOverview({ hosts, openAlerts = () => null, handledGuests = () => new Set(), forecasts, now = Date.now, timeoutMs = OVERVIEW_TIMEOUT_MS, ttlMs = OVERVIEW_TTL_MS, graceMs = DOWN_GRACE_MS, onbootWaitMs = ONBOOT_WAIT_MS }: OverviewDeps) {
  let cached: { at: number; value: Overview } | null = null;
  let inflight: Promise<Overview> | null = null;
  /** `<host>/<type>/<vmid>` -> onboot flag and when it was read. */
  const onboot = new Map<string, { at: number; on: boolean }>();
  /** Host id -> its running `onboot` reads, at most one run per host. Never rejects. */
  const onbootRuns = new Map<string, Promise<void>>();
  /** Guest config writes seen: a read that was under way during one may have the old flag. */
  let configWrites = 0;
  /** Host id -> the stopped guests of its last summary, whose flags decide `stoppedOnboot`. */
  const stoppedOf = new Map<string, OverviewGuest[]>();
  /** Hosts with a guest config written since their last summary began: its flag has to be read again. */
  const written = new Set<string>();
  /** Host id -> why and when Proxmox last did not answer; null once it has answered again. */
  const down = new Map<string, (Failure & { at: number }) | null>();
  /** Background reads of hosts that are down, at most one per host. */
  const retries = new Map<string, Promise<OverviewHost>>();
  /** Hosts whose running retry has had an answer. */
  const alive = new Set<string>();

  /** Deleted guests leave the onboot cache, so it never holds more than the hosts' guests. */
  function forgetGone(hostId: string, guests: readonly OverviewGuest[]): void {
    const present = new Set(guests.map((g) => `${hostId}/${g.type}/${g.vmid}`));
    for (const k of onboot.keys()) if (k.startsWith(`${hostId}/`) && !present.has(k)) onboot.delete(k);
  }

  /**
   * Reads the `onboot` flags of `due`. Proxmox has no list of them (`onboot` is in no answer but a
   * guest's config, up to PVE 9), so this is one read each. On a single node they are sent
   * together, in about one round trip. In a cluster pveproxy may pass them on to another node,
   * which rules that out (see `together` in pve.ts): there it is ONBOOT_CONCURRENCY at a time. Not tied
   * to one answer: it goes on until every guest is read. A host that cannot be reached ends it,
   * and a cluster node that does not answer loses the rest of its guests; a later answer retries.
   */
  async function readOnboot(source: OverviewSource, due: { key: string; node: string; path: string }[], single: boolean): Promise<void> {
    const downBefore = down.get(source.id);
    const silent = new Set<string>();
    let unreachable = false;
    const limit = createLimit(single ? TOGETHER.connections * TOGETHER.depth : ONBOOT_CONCURRENCY);
    await Promise.all(due.map(({ key, node, path }) => limit(async () => {
      const failure = down.get(source.id);
      if (unreachable || silent.has(node) || (failure && failure !== downBefore)) return;
      const writes = configWrites;
      try {
        const { data } = await source.pve.request("GET", path, { timeoutMs, ...(single ? { together: true } : {}) });
        if (writes !== configWrites) return;
        onboot.set(key, { at: now(), on: isRecord(data) && Number(data.onboot) === 1 });
      } catch (e) {
        if (!(e instanceof PveError)) return;
        if (e.code === "unreachable") unreachable = true;
        // 595 and up: pveproxy could not reach the cluster node it passed the request to.
        else if (e.code === "no-answer" || e.status >= 595) silent.add(node);
      }
    })));
  }

  const keyOf = (hostId: string, g: OverviewGuest) => `${hostId}/${g.type}/${g.vmid}`;
  const flagAge = (hostId: string, g: OverviewGuest) => now() - (onboot.get(keyOf(hostId, g))?.at ?? -Infinity);

  /** Starts reading the flags of `stopped` that are missing or old, and waits for them up to `waitMs`. */
  async function refreshOnboot(source: OverviewSource, stopped: OverviewGuest[], resources: unknown, localNode: string, waitMs: number): Promise<void> {
    const due = stopped.filter((g) => flagAge(source.id, g) >= ONBOOT_TTL_MS);
    if (!due.length) return;
    let run = onbootRuns.get(source.id);
    // Flags that are only being refreshed are waited for once, by the answer that starts it.
    const wait = !run || due.some((g) => !onboot.has(keyOf(source.id, g)));
    if (!run) {
      // Each guest's config lives on its own node (a cluster); resources tell which.
      const rows = Array.isArray(resources) ? resources.filter(isRecord) : [];
      const nodeOf = new Map(rows.map((r) => [`${String(r.type)}/${String(r.vmid)}`, String(r.node ?? "")]));
      const nodes = rows.filter((r) => r.type === "node");
      const reads = due.map((g) => {
        const node = nodeOf.get(`${g.type}/${g.vmid}`) || localNode;
        return { key: keyOf(source.id, g), node, path: `nodes/${encodeURIComponent(node)}/${g.type}/${g.vmid}/config` };
      });
      const single = nodes.length === 1 && reads.every((r) => r.node === nodes[0]!.node);
      run = readOnboot(source, reads, single).finally(() => onbootRuns.delete(source.id));
      onbootRuns.set(source.id, run);
    }
    if (wait) await atMost(run, Math.max(0, waitMs), undefined);
  }

  /** The stopped guests that start at boot, as far as is known now, or null: none known, and not every guest is checked. */
  function stoppedAtBoot(hostId: string): OverviewHostOk["stoppedOnboot"] {
    const stopped = stoppedOf.get(hostId) ?? [];
    const on = stopped.filter((g) => onboot.get(keyOf(hostId, g))?.on);
    if (!on.length && stopped.some((g) => flagAge(hostId, g) >= ONBOOT_MAX_AGE_MS)) return null;
    return on.map((g) => (g.name === undefined ? { type: g.type, vmid: g.vmid } : { type: g.type, vmid: g.vmid, name: g.name }));
  }

  /** `value` with the flags read since it was made; the same object when they change nothing. */
  function withFlags(value: Overview): Overview {
    let changed = false;
    const list = value.hosts.map((h) => {
      if (!h.ok) return h;
      const stoppedOnboot = stoppedAtBoot(h.id);
      // Both are in the order of the guest list.
      if (stoppedOnboot?.length === h.stoppedOnboot?.length && (stoppedOnboot ?? []).every((g, i) => g.vmid === h.stoppedOnboot![i]!.vmid)) return h;
      changed = true;
      return { ...h, stoppedOnboot };
    });
    return changed ? { ...value, hosts: list } : value;
  }

  async function hostSummary(source: OverviewSource, alerts: OverviewAlertInput[] | null, answered?: () => void): Promise<OverviewHost> {
    const deadline = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    written.delete(source.id);
    const alertInfo = alertSummary(alerts, source.id);
    const settle = <T>(p: Promise<T>) => until(p, signal).catch(() => null);
    const readNode = async () => {
      const node = await settle(source.pve.localNode());
      return { node, status: node ? await settle(source.pve.request("GET", `nodes/${encodeURIComponent(node)}/status`, { timeoutMs, maxAgeMs: SHARED_MAX_AGE_MS })) : null };
    };
    // Together with the resources, which need nothing from it. A host that was down is asked one thing.
    const ahead = down.get(source.id) ? null : readNode();
    let resources: unknown;
    try {
      // A host remembered as down is asked itself: this is how it is seen to be back.
      const how = down.get(source.id) ? { probe: true } : { maxAgeMs: SHARED_MAX_AGE_MS };
      resources = (await until(source.pve.request("GET", "cluster/resources", { timeoutMs, ...how }), signal)).data;
    } catch (e) {
      const failure = e instanceof Deadline ? { error: "Proxmox did not answer in time", noAnswer: true } : { error: (e as Error).message, noAnswer: e instanceof PveError && !!e.code };
      return downEntry(source, failure, alerts);
    }
    answered?.();
    let soonest: OverviewForecast | null = null;
    if (forecasts) {
      // Never waits for the RRD: the first overview after a start shows none, later ones do.
      void forecasts.ensure(source, activeStorages(resources)).catch(() => undefined);
      const f = soonestFull(forecasts.cached(source.id));
      if (f && f.daysTo100 !== null) soonest = { storage: f.storage, node: f.node, daysTo100: f.daysTo100, full100At: f.full100At, bytesPerDay: f.bytesPerDay };
    }
    // The reboot check runs over SSH and is cached for a minute: when that runs out, the last
    // answer is shown while a new one is read in the background, so the card never waits for it.
    const rebootRead = source.rebootRequired.read();
    rebootRead.catch(() => undefined);
    const lastReboot = source.rebootRequired.peek?.() ?? null;
    const [{ node, status }, reboot] = await Promise.all([
      ahead ?? readNode(),
      lastReboot ?? settle(rebootRead),
    ]);
    const base = summarize(source, resources, node, status?.data);
    forgetGone(source.id, base.guestList);

    // Guests already reported as "stopped unexpectedly" are in the alerts; do not list them twice.
    const alerted = new Set((alertInfo?.items ?? []).filter((a) => a.rule === "guestStopped").map((a) => a.url.split("?")[0]));
    const handled = handledGuests();
    const stopped = base.guestList.filter(
      (g) => g.status === "stopped" && !alerted.has(`/guests/${g.type}/${g.vmid}`) && !handled.has(`${source.id}/${g.type}/${g.vmid}`),
    );
    if (stopped.length && base.node) await refreshOnboot(source, stopped, resources, base.node, Math.min(onbootWaitMs, deadline - performance.now()));
    stoppedOf.set(source.id, stopped);
    return { ...base, alerts: alertInfo, rebootRequired: reboot?.available ? reboot.required : null, stoppedOnboot: stoppedAtBoot(source.id), soonestFull: soonest };
  }

  /** Reads one host and remembers whether it answered. Never rejects. */
  async function readHost(source: OverviewSource, alerts: OverviewAlertInput[] | null, answered?: () => void): Promise<OverviewHost> {
    try {
      const result = await hostSummary(source, alerts, answered);
      down.set(source.id, result.ok ? null : { at: now(), error: result.error, noAnswer: !!result.noAnswer });
      return result;
    } catch (e) {
      // Not Proxmox failing to answer: nothing to remember, the next build reads the host again.
      down.delete(source.id);
      return downEntry(source, { error: (e as Error).message || "Failed" }, alerts);
    }
  }

  function retry(source: OverviewSource, alerts: OverviewAlertInput[] | null): Promise<OverviewHost> {
    let run = retries.get(source.id);
    if (!run) {
      run = readHost(source, alerts, () => alive.add(source.id)).finally(() => {
        retries.delete(source.id);
        alive.delete(source.id);
      });
      retries.set(source.id, run);
    }
    return run;
  }

  async function build(): Promise<Overview> {
    const alerts = openAlerts();
    const started = performance.now();
    const results = new Map<string, OverviewHost>();
    const lastFailures = new Map<string, Failure>();
    const awaited: Promise<void>[] = [];
    const stale: { id: string; run: Promise<void> }[] = [];
    for (const source of hosts) {
      const memory = down.get(source.id);
      const run = (memory ? retry(source, alerts) : readHost(source, alerts)).then((r) => void results.set(source.id, r));
      if (!memory) {
        awaited.push(run);
        continue;
      }
      // A host that was down is not waited for: its old result stands in until the retry ends.
      lastFailures.set(source.id, memory);
      if (now() - memory.at > STALE_DOWN_MS) stale.push({ id: source.id, run });
    }
    await Promise.all(awaited);
    if (stale.length) {
      await atMost(Promise.all(stale.map((s) => s.run)), Math.max(0, graceMs - (performance.now() - started)), undefined);
      await Promise.all(stale.filter((s) => alive.has(s.id)).map((s) => s.run));
    }
    const list = hosts.map((h): OverviewHost => {
      const result = results.get(h.id);
      // Alerts are always this build's: a retry may have started in an earlier one.
      return result ? { ...result, alerts: alertSummary(alerts, h.id) } : downEntry(h, lastFailures.get(h.id)!, alerts);
    });
    return { generatedAt: now(), hosts: list };
  }

  /** It says "down" for a host that has answered since, also while it was being built, or has an `onboot` flag that was changed through the app. */
  const outdated = (value: Overview): boolean => written.size > 0 || value.hosts.some((h) => !h.ok && down.get(h.id) === null);

  return {
    /** When a host last did not answer, while it is still held to be down. */
    downSince: (id: string): number | undefined => down.get(id)?.at,
    /** A guest's config was written through the app: its `onboot` flag is read again for the next answer. */
    configWritten(hostId: string, type: "qemu" | "lxc", vmid: number): void {
      configWrites++;
      const flag = onboot.get(`${hostId}/${type}/${vmid}`);
      if (!flag) return;
      flag.at = -Infinity;
      written.add(hostId);
    },
    read(): Promise<Overview> {
      if (cached && now() - cached.at < ttlMs && !outdated(cached.value)) {
        cached.value = withFlags(cached.value);
        return Promise.resolve(cached.value);
      }
      inflight ??= build()
        .then((value) => {
          cached = { at: now(), value };
          return value;
        })
        .finally(() => (inflight = null));
      return inflight;
    },
  };
}
