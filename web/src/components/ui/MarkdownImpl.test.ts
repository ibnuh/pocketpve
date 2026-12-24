import { describe, expect, it, vi } from "vitest";

const sanitize = vi.hoisted(() => vi.fn((html: string, _config: { FORBID_TAGS: string[]; FORBID_ATTR: string[]; ALLOW_ARIA_ATTR: boolean }) => html));
vi.mock("dompurify", () => ({ default: { addHook: () => {}, sanitize } }));

const { renderMarkdown } = await import("./MarkdownImpl.tsx");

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
  it("still renders tables, also with cells left out", () => {
    const cells = (note: string) => renderMarkdown(note).match(/<t[dh]>/g)?.length;
    expect(cells("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 |")).toBe(6);
    expect(cells(`a|b|c|d|e|f\n-|-|-|-|-|-\n${"x\n".repeat(30)}`)).toBe(186);
    expect(cells(`|${" name |".repeat(12)}\n|${"-|".repeat(12)}\n${`|${" v |".repeat(12)}\n`.repeat(100)}`)).toBe(1212);
  });
});
