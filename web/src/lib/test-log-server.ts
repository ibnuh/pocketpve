// Set-up that the log tests share. Nothing outside the tests imports this.
import { answerLines, logReader } from "../../../server/src/log-read.ts";
import type { openLog } from "./log-open.ts";

type Read = (path: string, params: Record<string, unknown>) => Promise<{ data: unknown; total?: number | undefined }>;

/** `openLog` as the server answers it, with its own reader, over a Proxmox that is `read`. */
export const openLogOver =
  (read: Read): typeof openLog =>
  async (path, params, { onHead } = {}) => {
    const open = logReader(
      (segments, query) => read(segments.join("/"), Object.fromEntries([...new URLSearchParams(query)].map(([k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v]))),
      path.split("/").map(decodeURIComponent),
      (name) => (params[name] === undefined ? undefined : String(Number(params[name]) || params[name])),
    );
    if (!open) throw new Error(`Not a log: ${path}`);
    const answer = await open();
    if (answer.length > 1) onHead?.(answer[0]);
    return { ...answerLines(answer), more: answer[0].more };
  };
