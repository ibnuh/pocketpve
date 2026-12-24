// Runs in note-worker.ts only: some short notes keep marked busy for minutes, with little HTML to
// show for it, so no limit here catches them and the page ends the worker instead.
import { Marked } from "marked";
import { plainHtml } from "./note-text.ts";

/** The longest HTML shown for a note, which Proxmox keeps under 64 KB. A long link used by many
 *  short references makes far more. */
const MAX_HTML = 500_000;

/** Characters of link addresses and titles in the note being parsed. */
let linked = 0;

// Proxmox renders guest and node notes as Markdown (with inline HTML). Notes are written by
// anyone with config rights on the host, so the HTML is always sanitised before it is shown.
const marked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  // Stops before the HTML is built: it could run to hundreds of megabytes.
  walkTokens(token) {
    if (token.type !== "link" && token.type !== "image") return;
    linked += (token.href?.length ?? 0) + (token.title?.length ?? 0);
    if (linked > MAX_HTML) throw new Error("Too much HTML");
  },
  tokenizer: {
    /** Rows are padded to the width of the header, so a few KB could become millions of cells. A
     *  table someone filled in has fewer cells than characters: any other stays plain text. */
    table(src) {
      // This runs at every block, so what cannot become a wide table leaves early: the rest of
      // the note is only gone through under a header and delimiter row.
      const head = this.rules.other.tableHeader.exec(src);
      if (!head || !this.rules.other.tableDelimiter.test(head[2]!)) return false;
      // Never fewer than marked's columns, which are the same in both rows.
      const columns = Math.min(head[1]!.split("|").length, head[2]!.split("|").length);
      if (columns <= 2) return false;
      // marked ends a table at a line of spaces (a tab does not end it), or sooner.
      const end = src.search(/\n *\n/);
      const length = end < 0 ? src.length : end;
      let lines = 1;
      for (let i = src.indexOf("\n"); i >= 0 && i < length; i = src.indexOf("\n", i + 1)) lines++;
      return columns * lines > 2 * length + 200 ? undefined : false;
    },
  },
});

/** Plain text when it cannot be parsed (thousands of nested quotes overflow the stack) or grows too long. */
export function toHtml(text: string): string {
  linked = 0;
  try {
    const html = marked.parse(text) as string;
    if (html.length <= MAX_HTML) return html;
  } catch {
    // Shown as it is.
  }
  return plainHtml(text);
}
