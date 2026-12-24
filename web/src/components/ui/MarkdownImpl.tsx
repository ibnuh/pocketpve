import DOMPurify from "dompurify";
import { Marked } from "marked";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/cx.ts";
import { noteLink, noteResource } from "../../lib/note-urls.ts";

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

let hooked = false;
function purifier() {
  if (!hooked) {
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") {
        const href = node.getAttribute("href") ?? "";
        if (!noteLink(href, window.location.origin)) node.removeAttribute("href");
        else if (!href.startsWith("#")) {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
      }
      const src = node.getAttribute("src");
      if (src !== null && !noteResource(src)) node.removeAttribute("src");
      if (node.tagName === "IMG") {
        node.setAttribute("loading", "lazy");
        node.setAttribute("referrerpolicy", "no-referrer");
      }
    });
    hooked = true;
  }
  return DOMPurify;
}

/** Plain text when it cannot be parsed (thousands of nested quotes overflow the stack) or grows too long. */
function toHtml(text: string): string {
  linked = 0;
  try {
    const html = marked.parse(text) as string;
    if (html.length <= MAX_HTML) return html;
  } catch {
    // Shown as it is.
  }
  return `<pre>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
}

export function renderMarkdown(text: string): string {
  return purifier().sanitize(toHtml(text), {
    // Also everything else that loads or links by URL: see lib/note-urls.ts.
    // `id` and `name` would let a note stand in for a global of the page (window.CloseWatcher).
    // A note stays text inside its card: nothing that floats over the app (dialog, popover), poses
    // as part of it (role, aria: the shortcuts look for [role=dialog]) or takes keys and focus.
    FORBID_TAGS: ["dialog", "style", "form", "input", "button", "textarea", "select", "option", "iframe", "svg", "math", "video", "audio", "source", "track", "picture", "map", "area"],
    FORBID_ATTR: [
      "style", "class", "id", "name", "srcset", "poster", "background",
      "role", "popover", "popovertarget", "popovertargetaction", "command", "commandfor", "tabindex", "autofocus",
      "contenteditable", "accesskey", "draggable", "inert", "slot", "is",
    ],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  });
}

/** Sanitised Markdown (loaded on demand through `Markdown.tsx`, with marked and DOMPurify).
 *  `collapsedHeight` (px) clips long text behind a "Show all" toggle. */
export default function MarkdownImpl({ text, className, collapsedHeight }: { text: string; className?: string; collapsedHeight?: number }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !collapsedHeight) return;
    const measure = () => setLong(el.scrollHeight > collapsedHeight + 24);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [html, collapsedHeight]);

  const clipped = !!collapsedHeight && long && !open;
  return (
    <>
      <div
        ref={ref}
        tabIndex={-1}
        className={cx("md", clipped && "overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]", className)}
        style={clipped ? { maxHeight: collapsedHeight } : undefined}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {long && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          // 34px tall visually; the before layer grows the hit area to 46px, ending
          // exactly at the clipped text above (mt-1.5 = the 6px inset) instead of over it.
          className="relative -mb-2 mt-1.5 py-2 text-13 font-medium text-accent before:absolute before:-inset-y-1.5 before:inset-x-0"
        >
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}
