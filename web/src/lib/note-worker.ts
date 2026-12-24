// Parses one note off the main thread (see MarkdownImpl.tsx, which also sanitises the result).
import { toHtml } from "./note-html.ts";

self.onmessage = ({ data }: MessageEvent<string>) => self.postMessage(toHtml(data));
// Loaded.
self.postMessage(null);
