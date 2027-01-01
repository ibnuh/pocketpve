/**
 * Channel delivery: settings and secrets in `DATA_DIR/channels.json` (mode 600, atomic, apart
 * from alerts.json so the alert settings routes can never return a secret), fan-out of the
 * checker's notifications, test sends and the daily summary.
 *
 * Every channel runs on its own: a channel that throws, hangs or keeps failing never delays
 * another one or the checker (`dispatch` returns at once; the checker never awaits it).
 */
import { join } from "node:path";
import { jsonSaver, readIfThere } from "../store.ts";
import type { Severity } from "../types.ts";
import {
  applyChannelPatch,
  applyGlobalPatch,
  applyPingPatch,
  CHANNEL_KINDS,
  defaultChannel,
  defaultChannelsData,
  missingFields,
  normalizeChannelsData,
  publicChannels,
  type ChannelKind,
  type ChannelsData,
  type LastResult,
  type PublicChannels,
  type StoredChannel,
} from "./config.ts";
import { DeliveryError, MAX_RETRIES, realSendDeps, scrub, sendHttp, sendOnce, USER_AGENT, withRetry, type Message, type SendDeps } from "./send.ts";
import { buildSummary, localParts, summaryDue, type SummaryHost } from "./summary.ts";

export const CHANNELS_FILE = "channels.json";
/** More messages than this from one check go to a channel as one. */
export const MAX_PER_CHECK = 3;
/** Messages that wait for a channel's earlier ones; past this the oldest are dropped. */
export const MAX_QUEUED = 20;
export const SUMMARY_TICK_MS = 30_000;
/** "Send test" (a channel or the summary): at most one per channel per TEST_GAP_MS, and TEST_BURST in TEST_WINDOW_MS overall. */
export const TEST_GAP_MS = 5_000;
export const TEST_BURST = 10;
export const TEST_WINDOW_MS = 10 * 60_000;
export const PING_TIMEOUT_MS = 10_000;

const rank = (s: Severity) => (s === "critical" ? 2 : 1);

/** Does this channel want this message? */
export function wants(ch: StoredChannel, m: Message): boolean {
  if (m.kind === "resolve") {
    // Recovery from "unreachable" always goes out, like the push.
    if (!ch.sendResolved && m.alert?.rule !== "unreachable") return false;
  }
  return rank(m.severity) >= rank(ch.minSeverity);
}

/** Many messages at once become one (a host coming back with ten stopped guests). */
export function batchFor(list: Message[]): Message[] {
  if (list.length <= MAX_PER_CHECK) return list;
  const shown = list.slice(0, 10).map((m) => `• ${m.title}`);
  if (list.length > 10) shown.push(`… and ${list.length - 10} more`);
  return [
    {
      kind: "batch",
      severity: list.some((m) => m.severity === "critical" && m.kind !== "resolve") ? "critical" : "warning",
      title: `${list.length} alert updates`,
      body: shown.join("\n"),
      path: "/alerts",
    },
  ];
}

/** What the daily summary reports, per host. */
type SummarySource = () => { hosts: SummaryHost[]; multi: boolean };

export interface NotifierOptions {
  dir: string;
  send?: Partial<SendDeps>;
  warn?: (message: string) => void;
  log?: (message: string) => void;
}

export class Notifier {
  readonly file: string;
  data: ChannelsData;
  /** False when the file exists but could not be read: nothing is saved over it. */
  readonly writable: boolean;
  private readonly deps: SendDeps;
  private readonly warn: (m: string) => void;
  private summarySource: SummarySource | undefined;
  private readonly write: () => Promise<void>;
  private timer: NodeJS.Timeout | null = null;
  private summaryRunning = false;
  private readonly log: (m: string) => void;
  private pinging = false;
  private pingFailing = false;
  private tests: { key: string; at: number }[] = [];
  /** Per channel with a delivery under way: what is to follow it, oldest first. */
  private queues = new Map<ChannelKind, Message[]>();
  /** In-flight deliveries (tests wait for them). */
  readonly inflight = new Set<Promise<void>>();

  private constructor(file: string, data: ChannelsData, writable: boolean, opts: NotifierOptions) {
    this.file = file;
    this.data = data;
    this.write = jsonSaver(file, () => this.data);
    this.writable = writable;
    this.deps = { ...realSendDeps(), ...opts.send };
    this.warn = opts.warn ?? ((m) => console.warn(m));
    this.log = opts.log ?? ((m) => console.log(m));
  }

  static async open(opts: NotifierOptions): Promise<Notifier> {
    const file = join(opts.dir, CHANNELS_FILE);
    const text = await readIfThere(file);
    if (text === null) return new Notifier(file, defaultChannelsData(), true, opts);
    try {
      const n = new Notifier(file, normalizeChannelsData(JSON.parse(text)), true, opts);
      await n.save(); // mode 600 again, and fails early when the file became read-only
      return n;
    } catch (e) {
      (opts.warn ?? console.warn)(`alerts: ${file} cannot be read (${(e as Error).name}); notification channels are off until it is fixed or moved away`);
      return new Notifier(file, defaultChannelsData(), false, opts);
    }
  }

  setSummarySource(source: SummarySource) {
    this.summarySource = source;
  }

  save(): Promise<void> {
    if (!this.writable) return Promise.reject(new Error(`${CHANNELS_FILE} is damaged; fix it or move it away`));
    return this.write();
  }

  private saveQuietly(): Promise<void> {
    if (!this.writable) return Promise.resolve();
    return this.save().catch((e: Error) => this.warn(`alerts: cannot save ${CHANNELS_FILE}: ${e.message}`));
  }

  view(): PublicChannels {
    return publicChannels(this.data);
  }

  /* -------------------------------------------------------------- settings */

  async update(kind: ChannelKind, patch: unknown) {
    const result = applyChannelPatch(kind, this.data.channels[kind] as StoredChannel<typeof kind>, patch);
    if ("errors" in result) return result;
    (this.data.channels as Record<ChannelKind, StoredChannel>)[kind] = result.channel as StoredChannel;
    if (result.changed.length) await this.save();
    return { view: this.view(), changed: result.changed };
  }

  /** Forgets the channel's settings and secrets. */
  async remove(kind: ChannelKind) {
    (this.data.channels as Record<ChannelKind, StoredChannel>)[kind] = defaultChannel(kind) as StoredChannel;
    this.data.summary.channels = this.data.summary.channels.filter((k) => k !== kind);
    await this.save();
    return this.view();
  }

  async updateGlobal(patch: unknown, now = this.deps.now()) {
    const result = applyGlobalPatch(this.data, patch);
    if ("errors" in result) return result;
    const before = this.data.summary;
    this.data.appUrl = result.appUrl;
    this.data.summary = result.summary;
    // A summary turned on (or moved) to a time already past today starts tomorrow.
    if (result.summary.enabled && (!before.enabled || before.time !== result.summary.time)) {
      const { date, time } = localParts(now);
      this.data.summaryLastDate = time >= result.summary.time ? date : this.data.summaryLastDate === date ? null : this.data.summaryLastDate;
    }
    if (result.changed.length) await this.save();
    return { view: this.view(), changed: result.changed };
  }

  /* -------------------------------------------------------------- delivery */

  /** Notes how a send went. Never rejects; whoever sends waits for the save, so `idle` does too. */
  private record(kind: ChannelKind | "summary", last: LastResult): Promise<void> {
    if (kind === "summary") this.data.summaryLast = last;
    else this.data.channels[kind].last = last;
    return this.saveQuietly();
  }

  /** One message on one channel, with retries (none for tests). Never throws. */
  private async deliver(kind: ChannelKind, ch: StoredChannel, m: Message, retries = MAX_RETRIES): Promise<{ ok: boolean; detail?: string }> {
    try {
      await withRetry(() => sendOnce(kind, ch, m, this.data.appUrl, this.deps), { retries, sleep: this.deps.sleep });
      return { ok: true };
    } catch (e) {
      const detail = scrub(e instanceof DeliveryError ? e.message : "internal error", ch);
      if (!(e instanceof DeliveryError)) this.warn(`alerts: ${kind}: unexpected error while sending (${(e as Error)?.name ?? "error"})`);
      return { ok: false, detail };
    }
  }

  private track(p: Promise<void>) {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  /** Waits for the deliveries started so far (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  /* -------------------------------------------------------------- outage ping */

  async updatePing(patch: unknown) {
    const result = applyPingPatch(this.data.ping, patch);
    if ("errors" in result) return result;
    if (result.changed.length) {
      this.data.ping = result.ping;
      this.pingFailing = false;
      await this.save();
    }
    return { view: this.view(), changed: result.changed };
  }

  /** One GET. The detail is fixed-form (`HTTP 404`, `timeout`): it never holds the URL. */
  private async requestPing(url: string, lan: boolean): Promise<{ ok: boolean; detail?: string }> {
    try {
      await sendHttp({ url, lan, method: "GET", headers: { "User-Agent": USER_AGENT } }, this.deps.fetch, PING_TIMEOUT_MS);
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: e instanceof DeliveryError ? e.message : "internal error" };
    }
  }

  private recordPing({ ok, detail }: { ok: boolean; detail?: string }, test = false): Promise<void> {
    const before = this.data.ping.last;
    this.data.ping.last = { at: this.deps.now(), ok, ...(detail ? { detail } : {}), ...(test ? { test } : {}) };
    // Every minute: written only when the outcome changes, not to wear the disk for a time stamp.
    return test || before?.ok !== ok || before.detail !== detail || before.test ? this.saveQuietly() : Promise.resolve();
  }

  /** Tells the outside monitor that an alert check has finished. Skipped while one is still out. */
  ping(): Promise<void> {
    const { enabled, lan, secrets } = this.data.ping;
    const url = secrets.url;
    if (!enabled || !url || this.pinging) return Promise.resolve();
    this.pinging = true;
    const run = this.requestPing(url, lan)
      .then((r) => {
        // Changed while it was out: this answer is about the old address.
        if (this.data.ping.secrets.url !== url || !this.data.ping.enabled) return;
        if (r.ok === this.pingFailing) {
          this.pingFailing = !r.ok;
          if (r.ok) this.log("alerts: outage ping: working again");
          else this.warn(`alerts: outage ping failing: ${r.detail}`);
        }
        return this.recordPing(r);
      })
      .finally(() => (this.pinging = false));
    this.track(run);
    return run;
  }

  /** "Send test": one request, on or off. */
  async testPing(): Promise<{ ok: boolean; detail?: string }> {
    const { lan, secrets } = this.data.ping;
    if (!secrets.url) return { ok: false, detail: "no URL" };
    const r = await this.requestPing(secrets.url, lan);
    if (this.data.ping.secrets.url === secrets.url) await this.recordPing(r, true);
    return r;
  }

  /**
   * Hands the checker's notifications to every enabled channel. Returns at once; each channel
   * filters (severity, resolves), batches and sends on its own, in order.
   */
  dispatch(messages: readonly Message[]): void {
    if (messages.length) this.fanOut((ch) => batchFor(messages.filter((m) => wants(ch, m))));
  }

  /** One message written for each channel (the morning message filters by its settings). */
  dispatchEach(build: (ch: StoredChannel) => Message | null): void {
    this.fanOut((ch) => {
      const m = build(ch);
      return m ? [m] : [];
    });
  }

  private fanOut(listFor: (ch: StoredChannel) => Message[]): void {
    for (const kind of CHANNEL_KINDS) {
      try {
        const live = this.data.channels[kind] as StoredChannel;
        if (!live.enabled) continue;
        const list = listFor(structuredClone(live));
        if (list.length) this.enqueue(kind, list);
      } catch (e) {
        this.warn(`alerts: ${kind}: cannot prepare the message (${(e as Error)?.name ?? "error"})`);
      }
    }
  }

  /** One delivery at a time per channel, so what one check sends cannot overtake the check before. */
  private enqueue(kind: ChannelKind, list: Message[]): void {
    const waiting = this.queues.get(kind);
    const queue = waiting ?? [];
    queue.push(...list);
    const excess = queue.length - MAX_QUEUED;
    if (waiting && excess > 0) {
      queue.splice(0, excess);
      this.warn(`alerts: ${kind}: too many messages waiting, dropped the ${excess} oldest`);
    }
    if (waiting) return;
    this.queues.set(kind, queue);
    this.track(this.drain(kind, queue));
  }

  private async drain(kind: ChannelKind, queue: Message[]): Promise<void> {
    try {
      for (let m = queue.shift(); m; m = queue.shift()) {
        const live = this.data.channels[kind] as StoredChannel;
        if (!live.enabled) break;
        // A copy: a settings change while retrying does not mix two configurations.
        const r = await this.deliver(kind, structuredClone(live), m);
        // Removed or turned off while this was out: nothing to note on it.
        if (this.data.channels[kind].enabled) await this.record(kind, { at: this.deps.now(), ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) });
        if (!r.ok) this.warn(`alerts: ${kind} delivery failed: ${r.detail}`);
      }
    } catch (e) {
      this.warn(`alerts: ${kind}: ${(e as Error)?.name ?? "error"}`);
    } finally {
      this.queues.delete(kind);
    }
  }

  /** Counts a test send; false (and nothing counted) when it comes too soon. */
  allowTest(key: ChannelKind | "summary" | "ping", now = this.deps.now()): boolean {
    this.tests = this.tests.filter((t) => now - t.at < TEST_WINDOW_MS);
    if (this.tests.length >= TEST_BURST || this.tests.some((t) => t.key === key && now - t.at < TEST_GAP_MS)) return false;
    this.tests.push({ key, at: now });
    return true;
  }

  /** "Send test": one attempt, enabled or not, so it can be tried before turning it on. */
  async test(kind: ChannelKind): Promise<{ ok: boolean; detail?: string; missing?: string[] }> {
    const ch = structuredClone(this.data.channels[kind] as StoredChannel);
    const missing = missingFields(kind, ch);
    if (missing.length) return { ok: false, missing };
    const m: Message = {
      kind: "test",
      severity: "warning",
      title: "PocketPVE test",
      body: "This channel works: PocketPVE alerts will arrive here.",
      path: "/settings#notifications",
    };
    const r = await this.deliver(kind, ch, m, 0);
    await this.record(kind, { at: this.deps.now(), ok: r.ok, test: true, ...(r.detail ? { detail: r.detail } : {}) });
    return r;
  }

  /* -------------------------------------------------------------- daily summary */

  /** Sends the summary to its channels. `test`: now, to every chosen channel that is complete, on or off. */
  async sendSummary(test = false): Promise<{ sent: ChannelKind[]; failed: { kind: ChannelKind; detail: string }[]; skipped: ChannelKind[] }> {
    const source = this.summarySource?.() ?? { hosts: [], multi: false };
    const message = buildSummary(source.hosts, source.multi);
    const sent: ChannelKind[] = [];
    const failed: { kind: ChannelKind; detail: string }[] = [];
    const skipped: ChannelKind[] = [];
    await Promise.all(
      this.data.summary.channels.map(async (kind) => {
        const ch = structuredClone(this.data.channels[kind] as StoredChannel);
        if (missingFields(kind, ch).length || (!test && !ch.enabled)) return void skipped.push(kind);
        const r = await this.deliver(kind, ch, message, test ? 0 : MAX_RETRIES);
        if (r.ok) sent.push(kind);
        else failed.push({ kind, detail: r.detail ?? "failed" });
      }),
    );
    const at = this.deps.now();
    await this.record("summary", { at, ok: !failed.length && sent.length > 0, ...(failed.length ? { detail: failed.map((f) => `${f.kind}: ${f.detail}`).join(", ") } : !sent.length ? { detail: "no channel" } : {}), ...(test ? { test: true } : {}) });
    return { sent, failed, skipped };
  }

  /** Sends today's summary when it is due. */
  async tick(now = this.deps.now()): Promise<void> {
    if (this.summaryRunning || !this.writable || !summaryDue(this.data.summary, this.data.summaryLastDate, now)) return;
    this.summaryRunning = true;
    try {
      // Marked first: a crash while sending must not send it twice.
      this.data.summaryLastDate = localParts(now).date;
      await this.save();
      const r = await this.sendSummary(false);
      if (r.failed.length) this.warn(`alerts: daily summary failed on ${r.failed.map((f) => `${f.kind} (${f.detail})`).join(", ")}`);
    } catch (e) {
      this.warn(`alerts: daily summary: ${(e as Error).message}`);
    } finally {
      this.summaryRunning = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), SUMMARY_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
