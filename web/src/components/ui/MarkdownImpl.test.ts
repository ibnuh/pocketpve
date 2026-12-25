import { Renderer } from "marked";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cpuTimer } from "../../../../server/src/test-cpu.ts";

const sanitize = vi.hoisted(() => vi.fn((html: string, _config: { FORBID_TAGS: string[]; FORBID_ATTR: string[]; ALLOW_ARIA_ATTR: boolean }) => html));
vi.mock("dompurify", () => ({ default: { addHook: () => {}, sanitize } }));

const { parseNote, recalled, sanitizeNote } = await import("./MarkdownImpl.tsx");
const { toHtml } = await import("../../lib/note-html.ts");

/** What the worker and then the page do with a note. */
const renderMarkdown = (text: string) => sanitizeNote(toHtml(text));

describe("renderMarkdown", () => {
  it("lets a note name no element (it would stand in for a global of the page)", () => {
    renderMarkdown('<img name="CloseWatcher">');
    expect(sanitize.mock.calls[0]![1].FORBID_ATTR).toEqual(expect.arrayContaining(["id", "name"]));
  });
  it("keeps a note inside its card: no dialog or popover, nothing posing as part of the app", () => {
    renderMarkdown('<dialog open role="dialog">x</dialog>');
    const config = sanitize.mock.lastCall![1];
    expect(config.FORBID_TAGS).toContain("dialog");
    expect(config.FORBID_ATTR).toEqual(expect.arrayContaining(["role", "popover", "tabindex", "autofocus", "contenteditable", "accesskey", "draggable", "inert", "slot", "is"]));
    expect(config.ALLOW_ARIA_ATTR).toBe(false);
    // <details open> stays.
    expect(config.FORBID_ATTR).not.toContain("open");
  });
  it("shows a note as plain text when it is nested too deeply to parse", () => {
    const html = renderMarkdown(`${">".repeat(50_000)} <b>x</b> & y`);
    expect(html).toMatch(/^<pre>>+ &lt;b>x&lt;\/b> &amp; y<\/pre>$/);
  });
  it("does not let a small note grow into millions of table cells or megabytes of links", () => {
    const wide = `${"|".repeat(1366)}\n${"|-".repeat(1365)}|\n${"a\n".repeat(2000)}`;
    expect(renderMarkdown(wide).length).toBeLessThan(20_000);
    expect(renderMarkdown(`> ${wide.replaceAll("\n", "\n> ")}`).length).toBeLessThan(30_000);
    const links = `[a]: https://example.com/${"x".repeat(4000)}\n\n${"[a]".repeat(1300)}`;
    expect(renderMarkdown(links)).toMatch(/^<pre>\[a\]: https/);
  });
  it("counts a table as far as marked takes it: a line with a tab does not end it", () => {
    const note = `${"|".repeat(600)}\n${"|-".repeat(599)}|\n\t\n${"a\n".repeat(3000)}`;
    expect(renderMarkdown(note).length).toBeLessThan(20_000);
  });
  it("is not slow on many would-be tables without a blank line between them", () => {
    const notes = [
      "a\n=\n", // headings
      "|a|\n|-|\n", // one long table
      "a|b\n|-\n", // cell counts that differ: no table
      "a|b|c|d|e|f\n-|-|-|-|-|-|-\n",
    ].map((part) => part.repeat(Math.ceil(64_000 / part.length)));
    for (const note of notes) {
      const cpu = cpuTimer();
      renderMarkdown(note);
      expect(cpu()).toBeLessThan(1500);
    }
  });
  it("stops at many uses of one long link or title before building the HTML", () => {
    // The final length check would give plain text too, after building it all.
    const built = vi.spyOn(Renderer.prototype, "link");
    for (const def of [`https://example.com/${"x".repeat(32_000)}`, `/x "${"t".repeat(32_000)}"`, `/x "${"\\*".repeat(16_000)}"`]) {
      const note = `[a]: ${def}\n\n${"[a] ".repeat(8000)}`;
      const cpu = cpuTimer();
      expect(renderMarkdown(note)).toMatch(/^<pre>\[a\]: /);
      expect(cpu()).toBeLessThan(1500);
    }
    expect(built).not.toHaveBeenCalled();
    // The count starts again for every note.
    const note = `[a]: https://example.com/${"x".repeat(1000)}\n\n${"[a]".repeat(300)}`;
    for (let i = 0; i < 3; i++) expect(renderMarkdown(note)).toMatch(/^<p><a href=/);
    expect(built).toHaveBeenCalled();
    built.mockRestore();
  });
  it("still renders tables, also with cells left out", () => {
    const cells = (note: string) => renderMarkdown(note).match(/<t[dh]>/g)?.length;
    expect(cells("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 |")).toBe(6);
    expect(cells(`a|b|c|d|e|f\n-|-|-|-|-|-\n${"x\n".repeat(30)}`)).toBe(186);
    expect(cells(`|${" name |".repeat(12)}\n|${"-|".repeat(12)}\n${`|${" v |".repeat(12)}\n`.repeat(100)}`)).toBe(1212);
  });
});

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: { data: string | null }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() {
    FakeWorker.all.push(this);
  }
  says(data: string | null) {
    this.onmessage?.({ data });
  }
}

describe("parseNote", () => {
  const worker = () => FakeWorker.all.at(-1)!;
  beforeEach(() => {
    FakeWorker.all = [];
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends the note to a loaded worker, sanitises the answer, ends the worker and remembers", () => {
    const done = vi.fn();
    parseNote("*hi*", done);
    worker().says(null);
    expect(worker().postMessage).toHaveBeenCalledWith("*hi*");
    sanitize.mockClear();
    worker().says("<p><em>hi</em></p>");
    expect(sanitize).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledWith("<p><em>hi</em></p>");
    expect(worker().terminate).toHaveBeenCalled();
    expect(recalled("*hi*")).toBe("<p><em>hi</em></p>");
    parseNote("*hi*", done);
    expect(FakeWorker.all).toHaveLength(1);
    expect(done).toHaveBeenCalledTimes(2);
  });
  it("gives up after the time limit, counted from when the worker has loaded", () => {
    const done = vi.fn();
    parseNote("slow <b>", done);
    vi.advanceTimersByTime(5000);
    worker().says(null);
    vi.advanceTimersByTime(1499);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledExactlyOnceWith("<pre>slow &lt;b></pre>");
    expect(worker().terminate).toHaveBeenCalled();
    expect(recalled("slow <b>")).toBe("<pre>slow &lt;b></pre>");
  });
  it("shows plain text when the worker fails, never loads or cannot be made, and tries again later", () => {
    const done = vi.fn();
    parseNote("broken", done);
    worker().onerror!();
    expect(done).toHaveBeenLastCalledWith("<pre>broken</pre>");
    expect(worker().terminate).toHaveBeenCalled();
    parseNote("silent", done);
    vi.advanceTimersByTime(15_000);
    expect(done).toHaveBeenLastCalledWith("<pre>silent</pre>");
    expect(worker().terminate).toHaveBeenCalled();
    vi.stubGlobal("Worker", undefined);
    parseNote("*none*", done);
    expect(done).toHaveBeenLastCalledWith("<pre>*none*</pre>");
    for (const text of ["broken", "silent", "*none*"]) expect(recalled(text)).toBeUndefined();
  });
  it("ends the worker when the note changes or goes away, and drops what arrives after", () => {
    const done = vi.fn();
    const stop = parseNote("old", done);
    const old = worker();
    old.says(null);
    stop();
    expect(old.terminate).toHaveBeenCalled();
    parseNote("new", done);
    worker().says(null);
    worker().says("<p>new</p>");
    old.says("<p>old</p>");
    old.onerror!();
    vi.advanceTimersByTime(60_000);
    expect(done).toHaveBeenCalledExactlyOnceWith("<p>new</p>");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("remembers only the last few notes", () => {
    for (let i = 0; i < 9; i++) {
      parseNote(`note ${i}`, () => {});
      worker().says(null);
      worker().says(`<p>${i}</p>`);
    }
    expect(recalled("note 0")).toBeUndefined();
    expect(recalled("note 1")).toBe("<p>1</p>");
  });
});
