/**
 * The activity log: an append-only JSON Lines file in DATA_DIR (`activity.jsonl`, mode 600),
 * rotated by size (`activity.jsonl.1` … `.N`, the oldest dropped), plus the newest lines in
 * memory for fast reads. Older ones are read from the files when asked for (files.ts).
 *
 * `record` is synchronous and never throws: the event goes into memory at once and is written
 * in the background, batched. A write that fails is reported in the server log and dropped;
 * the request that caused the event never waits for the disk or sees the error.
 */
import { appendFile, chmod, mkdir, rename, stat, unlink, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { summarise } from "./describe.ts";
import { IdOrder, readBack } from "./files.ts";
import { eachEvent, idOfLine, marksOf, matcher, type ActivityFilter, type Marks } from "./search.ts";
import type { ActivityEvent, ActivityInput } from "./types.ts";

export const ACTIVITY_FILE = "activity.jsonl";
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const KEEP_FILES = 3;
export const TAIL_SIZE = 2000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
/** A line longer than this is not written (it cannot come from `record`'s capped fields). */
const MAX_LINE = 8 * 1024;

export interface ActivityQuery extends ActivityFilter {
  /** Only events with a smaller id (the previous page's `nextBefore`). */
  before?: number;
  limit?: number;
}

export interface ActivityPage {
  events: (ActivityEvent & { summary: string })[];
  /** Pass as `before` for the next page; null at the end. */
  nextBefore: number | null;
}

/** What the routes and hooks use: the real log, or nothing when ACTIVITY_LOG=0. */
export interface Activity {
  record(input: ActivityInput): void;
}

export interface ActivityLogOptions {
  maxBytes?: number;
  keep?: number;
  tailSize?: number;
  /** Where write failures go (tests). */
  warn?: (message: string) => void;
}

const EXPORT_BLOCK = 256 * 1024;

/** The id of a line in memory: `record` and `open` wrote it, so it has one. */
const idOf = (line: string): number => idOfLine(line) ?? 0;

async function endsWithNewline(file: string, size: number): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

export class ActivityLog implements Activity {
  readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly tailSize: number;
  private readonly warn: (message: string) => void;
  /** The newest events as their lines in the file, oldest first. */
  private tail: string[] = [];
  /** Whether their ids only grow: not when the files were written by two servers, or by hand. */
  private tailGrows = true;
  private readonly order = new IdOrder();
  /** True once events older than `tail[0]` exist only on disk. */
  private truncated = false;
  private nextId = 1;
  private size = 0;
  /** The file may end in a line cut short (power cut, full disk): the next batch starts a new one. */
  private torn = false;
  private pending: string[] = [];
  private writing: Promise<void> | null = null;
  private lastWarn = 0;

  private constructor(file: string, options: ActivityLogOptions) {
    this.file = file;
    this.maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
    this.keep = options.keep ?? KEEP_FILES;
    this.tailSize = options.tailSize ?? TAIL_SIZE;
    this.warn = options.warn ?? ((m) => console.warn(m));
  }

  /** Opens the log in `dir`, reading the newest events back into memory. */
  static async open(dir: string, options: ActivityLogOptions = {}): Promise<ActivityLog> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const log = new ActivityLog(join(dir, ACTIVITY_FILE), options);
    try {
      log.size = (await stat(log.file)).size;
      log.torn = log.size > 0 && !(await endsWithNewline(log.file, log.size));
      await chmod(log.file, 0o600).catch(() => {});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const newest: ActivityEvent[] = [];
    const all = { before: Infinity, above: Infinity, marks: null, order: log.order };
    log.truncated = !(await readBack(log.files(), { ...all, check: true }, (e) => newest.push(e) < log.tailSize));
    log.tail = newest.toReversed().map((e) => JSON.stringify(e));
    log.tailGrows = newest.every((e, i) => i === 0 || e.id <= newest[i - 1]!.id);
    let max = newest.reduce((n, e) => Math.max(n, e.id), 0);
    // The largest id can then be anywhere, and a new event must not get one that is taken.
    if (!log.order.everywhere)
      await readBack(log.files(), all, (e) => {
        max = Math.max(max, e.id);
        return true;
      });
    log.nextId = max + 1;
    return log;
  }

  /** The current file and the rotated ones, newest first. */
  private files(): string[] {
    return [this.file, ...Array.from({ length: this.keep }, (_, i) => `${this.file}.${i + 1}`)];
  }

  record(input: ActivityInput): void {
    try {
      const { ts, ...rest } = input;
      const event: ActivityEvent = { id: this.nextId++, ts: ts ?? Date.now(), ...rest };
      const line = JSON.stringify(event);
      this.tail.push(line);
      if (this.tail.length > this.tailSize) {
        this.tail.shift();
        this.truncated = true;
      }
      if (line.length <= MAX_LINE) this.pending.push(line);
      this.kick();
    } catch (e) {
      this.complain(`activity: cannot record an event: ${(e as Error).message}`);
    }
  }

  private complain(message: string): void {
    const t = Date.now();
    if (t - this.lastWarn < 60_000) return;
    this.lastWarn = t;
    this.warn(message);
  }

  private kick(): void {
    if (this.writing || !this.pending.length) return;
    this.writing = this.drain().finally(() => {
      this.writing = null;
      if (this.pending.length) this.kick();
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.length) {
      const batch = this.pending.splice(0);
      try {
        // Rotate before a batch that would push the file past the limit (never on an empty file).
        const bytes = batch.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
        if (this.size > 0 && this.size + bytes > this.maxBytes) await this.rotate();
        const fresh = this.size === 0;
        const lead = this.torn ? "\n" : "";
        await appendFile(this.file, `${lead}${batch.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
        if (fresh) await chmod(this.file, 0o600).catch(() => {});
        this.size += bytes + lead.length;
        this.torn = false;
      } catch (e) {
        this.torn = true;
        this.complain(`activity: cannot write ${this.file}: ${(e as Error).message}`);
      }
    }
  }

  private async rotate(): Promise<void> {
    const files = this.files();
    await unlink(files[files.length - 1]!).catch(() => {});
    for (let i = files.length - 2; i >= 0; i--) await rename(files[i]!, files[i + 1]!).catch(() => {});
    this.size = 0;
    this.torn = false;
  }

  /** Resolves once everything recorded so far is on disk (or failed). */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
  }

  async query(query: ActivityQuery): Promise<ActivityPage> {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? DEFAULT_LIMIT)));
    const before = query.before ?? Number.POSITIVE_INFINITY;
    const match = matcher(query);
    const marks = marksOf(query);
    const out: ActivityEvent[] = [];
    // One more than the page holds tells whether there is a next one.
    const take = (e: ActivityEvent) => !match(e) || out.push(e) <= limit;
    const { tail, truncated, nextId } = this;
    const oldest = tail.length ? idOf(tail[0]!) : Infinity;
    if (before > oldest || !this.tailGrows) await this.searchTail(before, marks, take);
    if (out.length <= limit && truncated)
      await readBack(this.files(), { before: Math.min(before, oldest), above: nextId, marks, order: this.order, lenient: true }, take);
    const more = out.length > limit;
    const page = out.slice(0, limit);
    return {
      events: page.map((e) => ({ ...e, summary: summarise(e) })),
      nextBefore: more ? page[page.length - 1]!.id : null,
    };
  }

  /** The events in memory below `before`, newest first, until `take` answers false. */
  private async searchTail(before: number, marks: Marks | null, take: (e: ActivityEvent) => boolean): Promise<void> {
    const tail = this.tail.slice();
    let [lo, hi] = [0, tail.length];
    while (this.tailGrows && lo < hi) {
      const mid = (lo + hi) >> 1;
      if (idOf(tail[mid]!) < before) lo = mid + 1;
      else hi = mid;
    }
    // A page's worth of lines at a time: often the first is all it takes, and between two the event loop has its turn.
    for (const count = MAX_LIMIT; hi > 0; hi -= count) {
      if (hi < tail.length) await setImmediate();
      const text = Buffer.from(tail.slice(Math.max(0, hi - count), hi).join("\n"));
      if (!eachEvent(text, 0, text.length, marks, (e) => e.id >= before || take(e))) return;
    }
  }

  /**
   * Every file, oldest first, as one JSON Lines text (the export), read as it is sent. What is
   * in the files now is what comes, also when they are rotated meanwhile.
   */
  async exportStream(): Promise<{ bytes: number; stream: ReadableStream<Uint8Array> }> {
    await this.flush();
    // Newest first: a rotation in between shows a file a second time, it does not hide one.
    const parts = new Map<number, { file: FileHandle; size: number }>();
    const close = () => Promise.allSettled([...parts.values()].map((p) => p.file.close()));
    try {
      for (const path of this.files()) {
        const file = await open(path, "r").catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
        });
        if (!file) continue;
        const { ino, size } = await file.stat();
        if (parts.has(ino)) await file.close();
        else parts.set(ino, { file, size });
      }
    } catch (e) {
      await close();
      throw e;
    }
    const left = [...parts.values()].reverse();
    let at = 0;
    return {
      bytes: left.reduce((n, p) => n + p.size, 0),
      stream: new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            while (left.length && at >= left[0]!.size) {
              left.shift();
              at = 0;
            }
            if (!left.length) {
              await close();
              return controller.close();
            }
            const { file, size } = left[0]!;
            const block = new Uint8Array(Math.min(EXPORT_BLOCK, size - at));
            const { bytesRead } = await file.read(block, 0, block.length, at);
            if (!bytesRead) throw new Error("a file of the activity log became shorter while it was exported");
            at += bytesRead;
            controller.enqueue(block.subarray(0, bytesRead));
          } catch (e) {
            await close();
            throw e;
          }
        },
        cancel: async () => void (await close()),
      }),
    };
  }
}
