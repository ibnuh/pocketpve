import DOMPurify from "dompurify";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../../lib/cx.ts";
import { plainHtml } from "../../lib/note-text.ts";
import { noteLink, noteResource } from "../../lib/note-urls.ts";
import { Skeleton } from "./Skeleton.tsx";

/** How long the worker gets to parse a note, and to load before that (a slow link). */
const PARSE_MS = 1500;
const LOAD_MS = 15_000;
/** Notes remembered, so going back to a tab does not show the placeholder again. */
const KEPT = 8;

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

export function sanitizeNote(html: string): string {
  return purifier().sanitize(html, {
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

const results = new Map<string, string>();

/** Sanitised HTML of a note parsed before. */
export const recalled = (text: string): string | undefined => results.get(text);

function remember(text: string, html: string): string {
  results.delete(text);
  results.set(text, html);
  if (results.size > KEPT) results.delete(results.keys().next().value!);
  return html;
}

/** Parses a note in a worker of its own and hands `done` the sanitised HTML: plain text when that
 *  takes too long or there is no worker, never parsed here. Returns what ends the worker and drops
 *  the result. */
export function parseNote(text: string, done: (html: string) => void): () => void {
  const known = recalled(text);
  if (known !== undefined) {
    done(remember(text, known));
    return () => {};
  }
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const end = () => {
    over = true;
    clearTimeout(timer);
    worker?.terminate();
  };
  const finish = (html: string, keep = true) => {
    if (over) return;
    end();
    const safe = sanitizeNote(html);
    done(keep ? remember(text, safe) : safe);
  };
  // Not remembered: a worker that did not load may load next time.
  const fail = () => finish(plainHtml(text), false);
  try {
    worker = new Worker(new URL("../../lib/note-worker.ts", import.meta.url), { type: "module" });
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<string | null>) => {
      if (over) return;
      if (data !== null) return finish(data);
      // Loaded: the time to parse counts from here.
      clearTimeout(timer);
      timer = setTimeout(() => finish(plainHtml(text)), PARSE_MS);
      worker!.postMessage(text);
    };
    timer = setTimeout(fail, LOAD_MS);
  } catch {
    fail();
  }
  return end;
}

/** Sanitised Markdown (loaded on demand through `Markdown.tsx`, with DOMPurify; marked loads
 *  in the worker).
 *  `collapsedHeight` (px) clips long text behind a "Show all" toggle. */
export default function MarkdownImpl({ text, className, collapsedHeight }: { text: string; className?: string; collapsedHeight?: number }) {
  // The last result stays while a changed text is parsed, so nothing flickers.
  const [last, setLast] = useState<string>();
  const html = recalled(text) ?? last;
  useEffect(() => parseNote(text, setLast), [text]);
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
  if (html === undefined) return <Skeleton className="h-4 w-2/3" />;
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
