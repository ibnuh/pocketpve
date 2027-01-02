/** Opens a log through the server (`GET /api/host/log`): one round trip, with what goes on screen first
 *  at the front of the answer, and every part usable as soon as it is there. */
import { gatherLog, type LogEnd, type LogPart } from "../../../server/src/log-read.ts";
import { ApiError, request } from "./api.ts";
import type { Params } from "./api.ts";

export interface OpenedLog {
  /** Lines before the first one in `lines`. */
  from: number;
  lines: string[];
  /** The log has newer lines. */
  more: boolean;
}

/** `path` is the log's Proxmox path. `onPart` gets each part as it arrives: what it got stays good when
 *  this fails later. */
export async function openLog(path: string, params: Params, { signal, onPart }: { signal?: AbortSignal; onPart?: (part: LogPart) => void } = {}): Promise<OpenedLog> {
  const log = gatherLog(onPart);
  let end: LogEnd | undefined;
  await request("GET", "/api/host/log", {
    params: { path, ...params },
    ...(signal ? { signal } : {}),
    onValue: (value) => {
      const v = value as LogPart | LogEnd | { error: { status: number; message: string; code?: string } };
      if ("error" in v) {
        const error = new ApiError(v.error.status, v.error.message);
        if (v.error.code) error.code = v.error.code;
        throw error;
      }
      if ("end" in v) end = v;
      else log.add(v);
    },
  });
  // Cut off, where the connection's end passes for the answer's.
  if (!end) throw new ApiError(0, "Cannot reach the PocketPVE server");
  return { ...log.log(), more: end.more };
}
