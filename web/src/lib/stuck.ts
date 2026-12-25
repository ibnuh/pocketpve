/**
 * Reads whose connection died without a word: the phone changed networks or slept, or a router
 * forgot the connection. The browser waits on it, and so would the app until its time limit.
 *
 * A read without an answer after a moment is not proof: Proxmox can be slow, and asking again
 * would only add to its work. So the server is asked, on another connection, whether the read
 * arrived. Only one that never did, or whose answer got lost, is sent again; aborting it closes
 * the dead connection (HTTP/1.1). Nothing extra is sent while answers come promptly. Writes are
 * never sent again.
 */
import { pageVisible } from "./page-visible.ts";

export const REQUEST_HEADER = "X-PocketPVE-Request";
/** Silence before the server is asked. Doubles each time it says the read is under way. */
export const ASK_AFTER_MS = 1500;
/** The same for a read that was sent again: the next idle connection may be dead as well. */
export const ASK_AGAIN_MS = 500;
const ASK_LIMIT_MS = 4000;
/** Connections a browser keeps to one HTTP/1.1 server: a request after that many waits its turn
 *  in the browser. Also how many dead ones there can be, so how often a read is sent again. */
export const CONNECTIONS = 6;
/** As MAX_ASKED in server/src/received.ts. */
const MAX_ASKED = 50;

interface Sent {
  id: string;
  askAt: number;
  wait: number;
  resends: number;
  /** The server had answered it at the last question already. */
  answered: boolean;
  /** Set while a read waits for its response headers. */
  resend: (() => void) | undefined;
}

/** Every request under way, writes and unfinished bodies too, oldest first. */
const sent = new Set<Sent>();
/** The server has shown that it knows the header (an older one, or a proxy between, may not). */
let understood = false;
let asking = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function schedule(): void {
  clearTimeout(timer);
  if (asking || !understood) return;
  let next = Infinity;
  for (const s of sent) if (s.resend) next = Math.min(next, s.askAt);
  if (next < Infinity) timer = setTimeout(() => void check(), Math.max(0, next - Date.now()));
}

/** `credentials: "omit"` is what gets it a connection of its own: browsers keep those apart
 *  from connections with cookies, so it neither queues behind dead ones nor reuses one. */
async function ask(ids: string[]): Promise<Record<string, unknown> | undefined> {
  const controller = new AbortController();
  const limit = setTimeout(() => controller.abort(), ASK_LIMIT_MS);
  try {
    const res = await fetch(`/api/health?requests=${ids.join(",")}`, { credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal });
    const body = res.ok ? ((await res.json()) as { requests?: unknown } | null) : undefined;
    return body?.requests && typeof body.requests === "object" ? (body.requests as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(limit);
  }
}

async function check(): Promise<void> {
  asking = true;
  // A read counts as use for the app lock: none is sent while nobody can see the page.
  await pageVisible();
  const from = Date.now();
  // Those sent at about the same time go into one question.
  const due = [...sent].filter((s) => s.resend && s.askAt <= from + 100).slice(0, MAX_ASKED);
  const ids = due.map((s) => s.id);
  const progress = due.length ? await ask(ids) : undefined;
  const took = Date.now() - from;
  const order = [...sent];
  const later = (s: Sent) => {
    s.answered = false;
    s.wait = Math.max(s.wait, ASK_AFTER_MS) * 2;
    s.askAt = Date.now() + s.wait;
  };
  due.forEach((s, i) => {
    if (!s.resend || s.id !== ids[i]) return; // answered or given up meanwhile
    const state = progress?.[s.id];
    // No word from the server either, or it is at work.
    if (!progress || state === "running") return later(s);
    // Its answer may be on its way still: lost only when it is not here by the next question.
    if (state !== undefined && !s.answered) {
      s.answered = true;
      s.askAt = Date.now() + ASK_AGAIN_MS + took;
      return;
    }
    // Not sent by the browser yet, most likely: every connection is taken.
    if (state === undefined && order.indexOf(s) >= CONNECTIONS) return later(s);
    if (s.resends >= CONNECTIONS) return void (s.askAt = Infinity);
    s.resends++;
    s.wait = ASK_AGAIN_MS + took;
    s.resend();
  });
  asking = false;
  schedule();
}

/** Follows one request from here to `end()`, which comes after its body. */
export function follow() {
  const s: Sent = { id: "", askAt: 0, wait: ASK_AFTER_MS, resends: 0, answered: false, resend: undefined };
  sent.add(s);
  return {
    /** The response of a read. `send` starts it under the given id, `abort` stops that one. */
    async read(send: (id: string) => Promise<Response>, abort: () => void): Promise<Response> {
      for (;;) {
        let again = false;
        s.id = newId();
        s.answered = false;
        s.askAt = Date.now() + s.wait;
        s.resend = () => {
          again = true;
          s.resend = undefined;
          // Behind the others, as in the browser's own queue.
          sent.delete(s);
          sent.add(s);
          abort();
        };
        schedule();
        try {
          const res = await send(s.id);
          if (again) continue;
          if (res.headers.has(REQUEST_HEADER)) understood = true;
          return res;
        } catch (e) {
          if (!again) throw e;
        } finally {
          if (!again) s.resend = undefined;
        }
      }
    },
    end(): void {
      sent.delete(s);
      schedule();
    },
  };
}

/** After a lock or sign-out nothing that was asked before it is sent again. */
export function neverResend(): void {
  for (const s of sent) s.resend = undefined;
  schedule();
}
