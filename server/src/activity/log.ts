/**
 * The activity log: an append-only JSON Lines file in DATA_DIR (`activity.jsonl`, mode 600),
 * rotated by size (`activity.jsonl.1` … `.N`, the oldest dropped), plus the newest events in
 * memory for fast reads.
 *
 * `record` is synchronous and never throws: the event goes into memory at once and is written
 * in the background, batched. A write that fails is reported in the server log and dropped;
 * the request that caused the event never waits for the disk or sees the error.
 */
import { appendFile, chmod, mkdir, readFile, rename, stat, unlink, open } from "node:fs/promises";
import { join } from "node:path";
import { summarise } from "./describe.ts";
import { ACTIVITY_KINDS, type ActivityEvent, type ActivityInput, type ActivityKind } from "./types.ts";

export const ACTIVITY_FILE = "activity.jsonl";
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const KEEP_FILES = 3;
export const TAIL_SIZE = 2000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
/** A line longer than this is not written (it cannot come from `record`'s capped fields). */
const MAX_LINE = 8 * 1024;

export interface ActivityQuery {
  host?: string;
  /** One kind or a comma list. */
  kind?: string;
  q?: string;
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
  now?: () => number;
  /** Where write failures go (tests). */
  warn?: (message: string) => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A parsed line, or null when it is not one of ours. */
export function parseLine(line: string): ActivityEvent | null {
  if (!line.trim()) return null;
  try {
    const v = JSON.parse(line) as unknown;
    if (!isRecord(v) || typeof v.id !== "number" || typeof v.ts !== "number" || typeof v.action !== "string") return null;
    if (!ACTIVITY_KINDS.includes(v.kind as ActivityKind) || typeof v.ok !== "boolean") return null;
    return v as unknown as ActivityEvent;
  } catch {
    return null;
  }
}

function matcher(query: ActivityQuery): (e: ActivityEvent) => boolean {
  const kinds = query.kind ? new Set(query.kind.split(",").map((k) => k.trim()).filter(Boolean)) : null;
  const needle = query.q?.trim().toLowerCase().slice(0, 100) || "";
  return (e) => {
    if (query.host && e.host !== query.host) return false;
    if (kinds && !kinds.has(e.kind)) return false;
    if (!needle) return true;
    const hay = [
      summarise(e),
      e.action,
      e.host,
      e.hostName,
      e.node,
      e.path,
      e.device,
      e.session,
      e.ip,
      e.upid,
      e.guest ? `${e.guest.vmid} ${e.guest.name ?? ""}` : "",
      ...Object.values(e.fields ?? {}).map(String),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    return hay.includes(needle);
  };
}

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
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  /** Oldest first. */
  private tail: ActivityEvent[] = [];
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
    this.now = options.now ?? Date.now;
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
    // Newest file first, until the tail is full.
    const loaded: ActivityEvent[] = [];
    let unread = false;
    const files = log.files();
    for (let i = 0; i < files.length; i++) {
      loaded.unshift(...(await log.readFile(files[i]!)));
      if (loaded.length >= log.tailSize) {
        unread = i < files.length - 1;
        break;
      }
    }
    log.truncated = unread || loaded.length > log.tailSize;
    log.tail = loaded.slice(-log.tailSize);
    log.nextId = loaded.reduce((max, e) => Math.max(max, e.id), 0) + 1;
    log.touchParsed();
    return log;
  }

  /** The current file and the rotated ones, newest first. */
  private files(): string[] {
    return [this.file, ...Array.from({ length: this.keep }, (_, i) => `${this.file}.${i + 1}`)];
  }

  /** Parsed files by path, valid while size and mtime match: paging and the app's poll
   *  through old events do not re-read megabytes of unchanged rotated files. Dropped a minute
   *  after the last read that needed the files, so an idle server does not hold them. */
  private parsed = new Map<string, { size: number; mtimeMs: number; events: ActivityEvent[] }>();
  private dropParsed: NodeJS.Timeout | undefined;

  private touchParsed(): void {
    clearTimeout(this.dropParsed);
    this.dropParsed = setTimeout(() => this.parsed.clear(), 60_000);
    this.dropParsed.unref();
  }

  private async readFile(file: string): Promise<ActivityEvent[]> {
    let text: string;
    let info: { size: number; mtimeMs: number };
    try {
      info = await stat(file);
      const hit = this.parsed.get(file);
      if (hit && hit.size === info.size && hit.mtimeMs === info.mtimeMs) return hit.events;
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.parsed.delete(file);
        return [];
      }
      throw e;
    }
    const events = text.split("\n").map(parseLine).filter((e): e is ActivityEvent => e !== null);
    this.parsed.set(file, { size: info.size, mtimeMs: info.mtimeMs, events });
    return events;
  }

  record(input: ActivityInput): void {
    try {
      const { ts, ...rest } = input;
      const event: ActivityEvent = { id: this.nextId++, ts: ts ?? this.now(), ...rest };
      this.tail.push(event);
      if (this.tail.length > this.tailSize) {
        this.tail.splice(0, this.tail.length - this.tailSize);
        this.truncated = true;
      }
      const line = JSON.stringify(event);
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
    const out: ActivityEvent[] = [];
    for (let i = this.tail.length - 1; i >= 0 && out.length <= limit; i--) {
      const e = this.tail[i]!;
      if (e.id < before && match(e)) out.push(e);
    }
    if (out.length <= limit && this.truncated) {
      this.touchParsed();
      // Older than memory: read the files (newest first) for what the tail no longer holds.
      const oldestInTail = this.tail[0]?.id ?? Number.POSITIVE_INFINITY;
      const bound = Math.min(before, oldestInTail);
      for (const file of this.files()) {
        if (out.length > limit) break;
        const events = await this.readFile(file).catch(() => []);
        for (let i = events.length - 1; i >= 0 && out.length <= limit; i--) {
          const e = events[i]!;
          if (e.id < bound && match(e)) out.push(e);
        }
      }
    }
    const more = out.length > limit;
    const page = out.slice(0, limit);
    return {
      events: page.map((e) => ({ ...e, summary: summarise(e) })),
      nextBefore: more ? page[page.length - 1]!.id : null,
    };
  }

  /** Every file, oldest first, as one JSON Lines text (the export). */
  async exportText(): Promise<string> {
    await this.flush();
    const parts: string[] = [];
    for (const file of this.files().reverse()) {
      try {
        parts.push(await readFile(file, "utf8"));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    return parts.join("");
  }
}
