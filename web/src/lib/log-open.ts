/** Opens a log through the server (`GET /api/host/log`): one round trip, with what goes on screen first
 *  at the front of the answer. */
import { answerLines, type LogAnswer, type LogHead } from "../../../server/src/log-read.ts";
import { request } from "./api.ts";
import type { Params } from "./api.ts";

export interface OpenedLog {
  /** Lines before the first one in `lines`. */
  from: number;
  lines: string[];
  /** The log has newer lines. */
  more: boolean;
}

/** `path` is the log's Proxmox path. `onHead` gets the first part when others are still on their way. */
export async function openLog(path: string, params: Params, { signal, onHead }: { signal?: AbortSignal; onHead?: (head: LogHead) => void } = {}): Promise<OpenedLog> {
  const answer = await request<LogAnswer>("GET", "/api/host/log", {
    params: { path, ...params },
    ...(signal ? { signal } : {}),
    // The list's opening bracket before it, the comma to the next part after it.
    ...(onHead ? { onFirstLine: (line) => onHead(JSON.parse(line.slice(1, -1)) as LogHead) } : {}),
  });
  return { ...answerLines(answer), more: answer[0].more };
}
