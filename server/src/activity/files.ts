/**
 * Reading the log's files from their newest end, a block at a time: what a page or a search asks
 * for is read, never a whole file, and between two blocks the event loop has its turn.
 */
import { open, type FileHandle } from "node:fs/promises";
import { eachEvent, idAt, type Marks } from "./search.ts";
import type { ActivityEvent } from "./types.ts";

/** A page of events is in one or two blocks of this size; each further one is twice as large… */
const FIRST_BLOCK = 32 * 1024;
/** …up to this, which is looked through in well under a millisecond. */
const MAX_BLOCK = 256 * 1024;
/** …or this, when every line in it has to be parsed. */
const MAX_PARSED_BLOCK = 64 * 1024;
/** What is read to see which ids are at some place in a file. */
const PROBE = 16 * 1024;
const NEWLINE = 0x0a;

/** Reads `length` bytes at `from`; fewer only when the file has become shorter. */
async function readAt(file: FileHandle, buf: Buffer, from: number, length: number): Promise<number> {
  let got = 0;
  while (got < length) {
    const { bytesRead } = await file.read(buf, got, length - got, from + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got;
}

/** Where each whole line of `buf` starts, and where the last one ends. */
function linesIn(buf: Buffer, atLineStart: boolean, atFileEnd: boolean): number[] {
  const ends: number[] = atLineStart ? [0] : [];
  for (let i = buf.indexOf(NEWLINE); i >= 0; i = buf.indexOf(NEWLINE, i + 1)) ends.push(i + 1);
  if (atFileEnd && ends.at(-1) !== buf.length) ends.push(buf.length);
  return ends;
}

/** How much of the text before the checked end is compared, to see that the file only grew. */
const LAST = 512;

interface Checked {
  grows: boolean;
  /** The last id up to `end`, where the last whole line that was checked ends. */
  lastId: number;
  end: number;
  last: Buffer;
  size: number;
  mtimeMs: number;
}

/**
 * Whether the ids in a file only grow, which is what lets a page be found without reading what is
 * newer. They do in what one server writes, not when two share a DATA_DIR or a file was put
 * together by hand. Each file is looked through once, and after that only what was added to it.
 */
export class IdOrder {
  private readonly files = new Map<number, Checked>();

  /** Whether the ids grow in every file checked so far. */
  get everywhere(): boolean {
    return [...this.files.values()].every((f) => f.grows);
  }

  async growsIn(file: FileHandle, { ino, size, mtimeMs }: { ino: number; size: number; mtimeMs: number }): Promise<boolean> {
    const known = this.files.get(ino);
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.grows;
    let { end, lastId, grows, last }: Omit<Checked, "size" | "mtimeMs"> = { end: 0, lastId: -Infinity, grows: true, last: Buffer.alloc(0) };
    // Only longer, and the same up to where it was checked: appended to. Anything else is a new text.
    if (known && known.size < size) {
      const same = Buffer.allocUnsafe(known.last.length);
      const got = await readAt(file, same, known.end - same.length, same.length);
      if (got === same.length && same.equals(known.last)) ({ end, lastId, grows, last } = known);
    }
    let buf = Buffer.allocUnsafe(Math.min(MAX_BLOCK, size - end));
    // In a file where they do not grow, nothing added changes that.
    while (grows && end < size) {
      const want = Math.min(buf.length, size - end);
      const text = buf.subarray(0, await readAt(file, buf, end, want));
      if (text.length < want) throw new Error("the file became shorter while it was read");
      let start = 0;
      for (let newline = text.indexOf(NEWLINE); newline >= 0 && grows; newline = text.indexOf(NEWLINE, start)) {
        const id = idAt(text, start, newline);
        if (id !== null) {
          grows = id >= lastId;
          lastId = id;
        }
        start = newline + 1;
      }
      if (start > 0) last = Buffer.from(text.subarray(Math.max(0, start - LAST), start));
      end += start;
      if (end + text.length - start === size) {
        // A last line without its end yet is looked at again when there is more.
        const id = start < text.length ? idAt(text, start, text.length) : null;
        if (grows && id !== null && id < lastId) return false;
        break;
      }
      // One line longer than the block.
      if (start === 0) buf = Buffer.allocUnsafe(Math.min(buf.length * 2, size - end));
    }
    this.files.delete(ino);
    this.files.set(ino, { grows, lastId, end, last, size, mtimeMs });
    // Files that were rotated away: the ones checked longest ago.
    if (this.files.size > 16) this.files.delete(this.files.keys().next().value!);
    return grows;
  }
}

/**
 * Where the events from id `before` on start in a file whose ids only grow. Lines are of similar
 * length, so the place is guessed from the ids at both ends and found in two or three short reads,
 * the first of them at the start of the file. `above` is an id larger than any in it; `firstId` in
 * the answer is the file's first, when that was read.
 */
async function offsetOf(file: FileHandle, size: number, before: number, above: number): Promise<{ at: number; firstId?: number }> {
  if (before >= above) return { at: size };
  let [lo, hi, loId, hiId] = [0, size, 0, above];
  let firstId: number | undefined;
  let width = PROBE;
  for (let tries = 0; lo < hi; tries++) {
    // Guessing wrong again and again (ids with a large gap): halve what is left instead.
    const share = tries === 0 ? 0 : tries < 5 && hiId > loId ? Math.min(1, Math.max(0, (before - loId) / (hiId - loId))) : 0.5;
    const from = Math.max(lo, Math.min(hi - width, Math.floor(lo + share * (hi - lo) - width / 2)));
    const to = Math.min(hi, from + width);
    const buf = Buffer.allocUnsafe(to - from);
    const text = buf.subarray(0, await readAt(file, buf, from, to - from));
    const starts = linesIn(text, from === lo, to === hi);
    const ids: [at: number, id: number][] = [];
    const look = (i: number) => {
      const id = i + 1 < starts.length ? idAt(text, starts[i]!, starts[i + 1]!) : null;
      if (id !== null) ids.push([from + starts[i]!, id]);
      return id !== null;
    };
    let first = 0;
    while (first < starts.length - 1 && !look(first)) first++;
    let last = starts.length - 2;
    while (last > first && !look(last)) last--;
    if (!ids.length) {
      // Damaged, or one very long line.
      if (from === lo && to === hi) return { at: hi, firstId };
      width *= 2;
      continue;
    }
    const [[lowAt, lowId], [highAt, highId]] = [ids[0]!, ids.at(-1)!];
    if (from === 0) firstId = lowId;
    if (lowId >= before) {
      if (from === lo) return { at: lowAt, firstId };
      [hi, hiId] = [lowAt, lowId];
    } else if (highId < before) {
      if (to === hi) return { at: hi, firstId };
      // Past that line, or the same one would be found again.
      [lo, loId] = [from + starts[last + 1]!, highId];
    } else {
      for (let i = first + 1; i <= last; i++) {
        const id = idAt(text, starts[i]!, starts[i + 1]!);
        if (id !== null && id >= before) return { at: from + starts[i]!, firstId };
      }
      return { at: highAt, firstId };
    }
  }
  return { at: hi, firstId };
}

/** The whole lines that end at some place in a file, as many as fit in the block read. */
interface Block {
  text: Buffer;
  /** Where the first whole line starts in `text`; the part before it is the next block's. */
  start: number;
  /** The place in the file of that line. */
  from: number;
}

/** Reads a block of `length` bytes up to `end`; a longer one when not even a whole line fits. */
async function blockBefore(file: FileHandle, end: number, length: number, buf: Buffer): Promise<Block> {
  for (; ; length *= 2) {
    const from = Math.max(0, end - length);
    const into = buf.length < end - from ? Buffer.allocUnsafe(end - from) : buf;
    const text = into.subarray(0, await readAt(file, into, from, end - from));
    if (from === 0) return { text, start: 0, from };
    const start = text.indexOf(NEWLINE) + 1;
    if (start > 0 && start < text.length) return { text, start, from: from + start };
    if (text.length < end - from) throw new Error("the file became shorter while it was read");
  }
}

/**
 * Hands the events of `paths` (newest file first) with an id below `before` to `take`, newest
 * first, until it answers false; then the answer is false too. `above` is an id larger than any
 * there. A missing file is passed over, and with `lenient` so is one that cannot be read. With
 * `check`, every file read is checked for its order, not only those a place is looked for in.
 */
export async function readBack(
  paths: readonly string[],
  { before, above, marks, order, lenient = false, check = false }: { before: number; above: number; marks: Marks | null; order: IdOrder; lenient?: boolean; check?: boolean },
  take: (e: ActivityEvent) => boolean,
): Promise<boolean> {
  const wanted = (e: ActivityEvent) => e.id >= before || take(e);
  const seen = new Set<number>();
  const most = marks ? MAX_BLOCK : MAX_PARSED_BLOCK;
  let length = FIRST_BLOCK;
  // One is looked through while the next is read into the other.
  const bufs = [Buffer.allocUnsafe(0), Buffer.allocUnsafe(0)];
  const read = (file: FileHandle, end: number) => {
    if (bufs[0]!.length < length) bufs[0] = Buffer.allocUnsafe(length);
    bufs.reverse();
    const block = blockBefore(file, end, length, bufs[1]!);
    length = Math.min(length * 2, most);
    return block;
  };
  for (const path of paths) {
    let file: FileHandle | undefined;
    let next: Promise<Block> | null = null;
    try {
      file = await open(path, "r");
      const info = await file.stat();
      const { size, ino } = info;
      // Rotated to its next name since it was read.
      if (seen.has(ino)) continue;
      seen.add(ino);
      const grows = (check || before < above) && (await order.growsIn(file, info));
      const { at: end, firstId } = grows ? await offsetOf(file, size, before, above) : { at: size };
      above = Math.min(above, firstId ?? above);
      // The first block is often the last one needed: only after it is the next read ahead.
      for (let block = end > 0 ? await read(file, end) : null, first = true; block; first = false) {
        const { text, start, from } = block;
        if (from > 0 && !first) next = read(file, from);
        if (!eachEvent(text, start, text.length, marks, wanted)) return false;
        if (from === 0) {
          const newline = text.indexOf(NEWLINE);
          above = Math.min(above, idAt(text, 0, newline < 0 ? text.length : newline) ?? above);
        }
        block = from > 0 ? await (next ?? read(file, from)) : null;
        next = null;
      }
    } catch (e) {
      if (!lenient && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    } finally {
      await next?.catch(() => {});
      await file?.close();
    }
  }
  return true;
}
