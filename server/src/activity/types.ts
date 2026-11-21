/**
 * One line of the activity log (`DATA_DIR/activity.jsonl`): something done through PocketPVE.
 * Only what is listed here is ever stored; request bodies never are (see redact.ts).
 */

/** What the app's filters group by. `auth` covers sign-in, sign-out, passkeys and TOTP; `agent`
 *  agent tokens and approvals (what an agent did is filed under its own kind, with `agent` set). */
export type ActivityKind = "power" | "config" | "backup" | "console" | "auth" | "settings" | "alert" | "agent";
export const ACTIVITY_KINDS: readonly ActivityKind[] = ["power", "config", "backup", "console", "auth", "settings", "alert", "agent"];

export type FieldValue = string | number | boolean;

export interface ActivityGuest {
  type: "qemu" | "lxc";
  vmid: number;
  /** The guest's name when the server knew it at the time. */
  name?: string;
}

export interface ActivityEvent {
  /** Increasing across restarts; the paging cursor (`before`). */
  id: number;
  /** Epoch milliseconds. */
  ts: number;
  kind: ActivityKind;
  /** What was done, e.g. `guest.stop`, `signin`, `console.open` (summarise.ts turns it into text). */
  action: string;
  ok: boolean;
  /** HTTP status of the answer, when there was one. */
  status?: number;
  /** Proxmox host id and name. */
  host?: string;
  hostName?: string;
  /** User-Agent family, e.g. "Android Chrome". */
  device?: string;
  /** Short id of the session (cookie), so two phones of the same kind can be told apart. */
  session?: string;
  /** Done by an agent token: its name. */
  agent?: string;
  /** Client address (sign-in events), from clientIp() with TRUSTED_PROXIES. */
  ip?: string;
  /** Proxmox passthrough: method and API path (no query string). */
  method?: string;
  path?: string;
  node?: string;
  guest?: ActivityGuest;
  upid?: string;
  /** A few allow-listed request parameters, values capped (redact.ts). */
  fields?: Record<string, FieldValue>;
  /** Why it failed, capped. */
  error?: string;
  /** Consoles: how long the session was open. */
  durationS?: number;
}

/** What callers hand to `record`: the log adds `id` and `ts`. */
export type ActivityInput = Omit<ActivityEvent, "id" | "ts"> & { ts?: number };
