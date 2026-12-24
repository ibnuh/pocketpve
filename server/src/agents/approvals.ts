/**
 * Requests from agent tokens that wait for the owner. Kept in memory only: a restart drops
 * every pending request (the agent sees it as gone, and nothing runs), and a request is never
 * run twice, before or after a restart.
 *
 * Life of one: `pending` -> `approved` (claimed by the owner, about to run) -> `executed` or
 * `failed`; or `pending` -> `denied` / `expired` / `cancelled` (its token was revoked).
 * `claim` flips pending to approved synchronously, so two approvals racing each other cannot
 * both run it.
 */
import { randomBytes } from "node:crypto";

export type ApprovalStatus = "pending" | "approved" | "executed" | "failed" | "denied" | "expired" | "cancelled";

export interface StoredRequest {
  method: string;
  /** Path and query under the origin, e.g. `/api/pve/nodes/pve/lxc/112/status/reboot`. */
  target: string;
  /** The body exactly as it arrived (never logged). */
  body: string;
  /** X-PocketPVE-Host. */
  hostId: string;
}

export interface ApprovalResult {
  status: number;
  /** The task a Proxmox write started. */
  upid?: string;
  /** The answer, when it was not a UPID (an alert action's alert, say). */
  data?: unknown;
  message?: string;
}

export interface ShownParam {
  name: string;
  /** Null for a secret (a password, a token): only that it is set. */
  value: string | null;
}

/**
 * An approval shows a request's values and path in full, never cut: what the owner cannot read
 * would still run. A request longer than this is not held at all.
 */
export const MAX_SHOWN_VALUES = 32_000;
export const MAX_SHOWN_PATH = 2000;
export const MAX_SHOWN_PARAMS = 200;
/** Once decided there is nothing left to judge: long values go, so old requests stay small. */
const MAX_DONE_VALUE = 500;
/** Values the owner does not need to read. SSH keys are public, and the point of a request that sets them. */
const SECRET = /pass|secret|token|ticket|private|encryption-key|keyring/i;

/** Another cluster's API token, one key of the `target-endpoint` property string; its host must stay readable. */
const ENDPOINT_TOKEN = /(apitoken\s*=\s*)[^,]+/gi;

const asText = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v) ?? ""));

/** Whether a request is too long to be shown to the owner in full (all values counted together). */
export const tooLongToShow = (params: Record<string, unknown>, path: string): boolean =>
  path.length > MAX_SHOWN_PATH || Object.keys(params).length > MAX_SHOWN_PARAMS || Object.values(params).reduce<number>((n, v) => n + asText(v).length, Object.keys(params).join("").length) > MAX_SHOWN_VALUES;

/**
 * Every parameter of a request, none left out and none cut: the owner decides about all of it,
 * not about what a bot puts first. A secret says only that it is set.
 * Only what is shown changes: the stored request runs as it was sent.
 */
export function shownParams(params: Record<string, unknown>): ShownParam[] {
  return Object.entries(params).map(([name, v]) => {
    if (SECRET.test(name)) return { name, value: null };
    const value = asText(v);
    // Only there: elsewhere "apitoken=" is just text, and hiding it would hide part of what runs.
    return { name, value: name === "target-endpoint" ? value.replace(ENDPOINT_TOKEN, "$1(hidden)") : value };
  });
}

export interface Approval {
  id: string;
  tokenId: string;
  tokenName: string;
  hostId: string;
  hostName: string;
  /** The activity log's action name, e.g. `guest.reboot`. */
  action: string;
  /** "reboot CT 112 jellyfin on proxmox". */
  summary: string;
  guest?: { type: "qemu" | "lxc"; vmid: number; name?: string };
  node?: string;
  /** Names of the parameters sent. */
  paramKeys: string[];
  /** The parameters as they will be sent, for the owner to judge. */
  params: ShownParam[];
  method: string;
  path: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  result: ApprovalResult | null;
  /** The request as it will run; not part of any answer. */
  request: StoredRequest;
  /** Set once the stored request has been handed to the router; a second run is refused. */
  consumed: boolean;
}

export type PublicApproval = Omit<Approval, "request" | "consumed">;

export const publicApproval = ({ request: _r, consumed: _c, ...rest }: Approval): PublicApproval => rest;

/** Pending requests one token may have at once; more are refused (no push storm). */
export const MAX_PENDING_PER_TOKEN = 10;
/** Decided requests kept for the owner's list and the agents' polls. */
const KEEP_DONE = 200;

export type WaitResult = "changed" | "timeout" | "aborted" | "stopped";

export type NewApproval = Omit<Approval, "id" | "status" | "createdAt" | "expiresAt" | "decidedAt" | "result" | "consumed"> & { timeoutMin: number };

export class Approvals {
  private items = new Map<string, Approval>();
  private waiters = new Map<string, Set<(why: WaitResult) => void>>();
  private stopped = false;
  private listeners = new Set<(a: Approval) => void>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Called on every status change (activity log, push). */
  onChange(fn: (a: Approval) => void): void {
    this.listeners.add(fn);
  }

  private changed(a: Approval): void {
    if (a.status !== "pending" && a.status !== "approved") {
      a.request = { ...a.request, body: "" };
      a.params = a.params.map((p) => (p.value !== null && p.value.length > MAX_DONE_VALUE ? { ...p, value: `${p.value.slice(0, MAX_DONE_VALUE)}…` } : p));
    }
    for (const fn of this.listeners) {
      try {
        fn(a);
      } catch (e) {
        console.warn(`approvals: listener failed: ${(e as Error).message}`);
      }
    }
    const w = this.waiters.get(a.id);
    if (w) {
      this.waiters.delete(a.id);
      for (const fn of w) fn("changed");
    }
  }

  pendingCount(tokenId?: string): number {
    this.sweep();
    let n = 0;
    for (const a of this.items.values()) if (a.status === "pending" && (tokenId === undefined || a.tokenId === tokenId)) n++;
    return n;
  }

  create(input: NewApproval): Approval | { error: string } {
    this.sweep();
    if (this.pendingCount(input.tokenId) >= MAX_PENDING_PER_TOKEN)
      return { error: `This token already has ${MAX_PENDING_PER_TOKEN} requests waiting for approval` };
    const { timeoutMin, ...rest } = input;
    const at = this.now();
    const a: Approval = {
      ...rest,
      id: randomBytes(12).toString("base64url"),
      status: "pending",
      createdAt: at,
      expiresAt: at + timeoutMin * 60_000,
      decidedAt: null,
      result: null,
      consumed: false,
    };
    this.items.set(a.id, a);
    this.trim();
    this.changed(a);
    return a;
  }

  get(id: string): Approval | undefined {
    this.sweep();
    return this.items.get(id);
  }

  list(): Approval[] {
    this.sweep();
    return [...this.items.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Pending -> approved, synchronously; null when it is not pending any more. */
  claim(id: string): Approval | null {
    this.sweep();
    const a = this.items.get(id);
    if (!a || a.status !== "pending") return null;
    a.status = "approved";
    a.decidedAt = this.now();
    this.changed(a);
    return a;
  }

  /**
   * Hands the stored request to the router exactly once. True when `id` is approved, not yet
   * run, and the request about to run is the stored one.
   */
  consume(id: string, request: StoredRequest): boolean {
    const a = this.items.get(id);
    if (!a || a.status !== "approved" || a.consumed) return false;
    const r = a.request;
    if (r.method !== request.method || r.target !== request.target || r.body !== request.body || r.hostId !== request.hostId) return false;
    a.consumed = true;
    return true;
  }

  finish(id: string, result: ApprovalResult): void {
    const a = this.items.get(id);
    if (!a || a.status !== "approved") return;
    a.status = result.status >= 200 && result.status < 300 ? "executed" : "failed";
    a.result = result;
    this.changed(a);
  }

  deny(id: string): Approval | null {
    this.sweep();
    const a = this.items.get(id);
    if (!a || a.status !== "pending") return null;
    a.status = "denied";
    a.decidedAt = this.now();
    this.changed(a);
    return a;
  }

  /** A revoked or deleted token: its pending requests can never run. */
  cancelToken(tokenId: string): void {
    for (const a of this.items.values())
      if (a.tokenId === tokenId && a.status === "pending") {
        a.status = "cancelled";
        a.decidedAt = this.now();
        this.changed(a);
      }
  }

  /** Expires what has run out of time. Called on every read and by a timer. */
  sweep(): void {
    const at = this.now();
    for (const a of this.items.values())
      if (a.status === "pending" && a.expiresAt <= at) {
        a.status = "expired";
        a.decidedAt = at;
        this.changed(a);
      }
  }

  /**
   * Resolves when the request changes status ("changed"), after `ms` ("timeout"), when `signal`
   * aborts ("aborted", the client went away) or at once after `stop()` ("stopped").
   */
  wait(id: string, ms: number, signal?: AbortSignal): Promise<WaitResult> {
    if (this.stopped) return Promise.resolve("stopped");
    if (signal?.aborted) return Promise.resolve("aborted");
    return new Promise((resolve) => {
      let set = this.waiters.get(id);
      if (!set) this.waiters.set(id, (set = new Set()));
      const done = (why: WaitResult) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const current = this.waiters.get(id);
        if (current) {
          current.delete(done);
          if (!current.size) this.waiters.delete(id);
        }
        resolve(why);
      };
      const onAbort = () => done("aborted");
      const timer = setTimeout(() => done("timeout"), ms);
      set.add(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Shutdown: every waiting long poll answers now, and later waits do not wait. */
  stop(): void {
    this.stopped = true;
    const all = [...this.waiters.values()];
    this.waiters.clear();
    for (const set of all) for (const fn of [...set]) fn("stopped");
  }

  private trim(): void {
    const done = [...this.items.values()].filter((a) => a.status !== "pending" && a.status !== "approved");
    if (done.length <= KEEP_DONE) return;
    done.sort((a, b) => a.createdAt - b.createdAt);
    for (const a of done.slice(0, done.length - KEEP_DONE)) this.items.delete(a.id);
  }
}
