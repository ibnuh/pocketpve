/**
 * Web Push delivery. Payloads are `{ title, body, url }` and nothing else. Subscriptions are
 * only accepted for the browsers' own push services, so a session cannot point the server at
 * an arbitrary URL; ones the push service reports gone (404/410) are dropped.
 */
import type { PushSubscription, RequestOptions, SendResult } from "web-push";
import { newSubscriptionId, UNKNOWN_DEVICE, type AlertStore, type StoredSubscription } from "./store.ts";
import type { PushPayload } from "./types.ts";
import { isRecord } from "../pve.ts";

/** Push services of Chrome/Edge/Opera/Samsung (FCM), Firefox (Autopush), Safari (APNs) and Windows (WNS). */
export const PUSH_HOST_SUFFIXES = ["fcm.googleapis.com", "jmt17.google.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];
export const MAX_SUBSCRIPTIONS = 20;
const TTL_SECONDS = 24 * 3600;
const SEND_TIMEOUT_MS = 10_000;

function base64urlBytes(v: unknown): Buffer | null {
  if (typeof v !== "string" || v.length > 200 || !/^[A-Za-z0-9_-]+={0,2}$/.test(v)) return null;
  return Buffer.from(v.replace(/=+$/, ""), "base64url");
}

export function pushHostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase();
  // "127.0.0.1;.push.apple.com" is one name to `new URL`, but not to every URL parser.
  if (!/^[a-z0-9.-]+$/.test(h)) return false;
  return PUSH_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

/** Checks the browser's `PushSubscription.toJSON()`. Returns the error message or the subscription. */
export function parseSubscription(input: unknown): { subscription: PushSubscription } | { error: string } {
  if (!isRecord(input)) return { error: "Body must be a push subscription" };
  const { endpoint, keys } = input;
  if (typeof endpoint !== "string" || endpoint.length > 2048) return { error: "Invalid endpoint" };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { error: "Invalid endpoint" };
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443"))
    return { error: "The endpoint must be an https URL of a push service" };
  if (!pushHostAllowed(url.hostname)) return { error: `Unknown push service ${url.hostname}` };
  if (!isRecord(keys)) return { error: "Missing keys" };
  const p256dh = base64urlBytes(keys.p256dh);
  const auth = base64urlBytes(keys.auth);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 4) return { error: "Invalid p256dh key" };
  if (!auth || auth.length !== 16) return { error: "Invalid auth secret" };
  return { subscription: { endpoint, keys: { p256dh: keys.p256dh as string, auth: keys.auth as string } } };
}

export type Send = (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<SendResult>;

export interface SendSummary {
  sent: number;
  failed: number;
  /** Subscriptions the push service said no longer exist; they were removed. */
  removed: number;
}

/** A subscribed device as the owner sees it: never the endpoint or the keys. */
export interface PushDevice {
  id: string;
  device: string;
  createdAt: number;
  /** The one asking. */
  current: boolean;
}

/** Loaded with the first notification, not at the start of the server. */
const webPushSend: Send = async (...args) => (await import("web-push")).sendNotification(...args);

export function createPusher(store: AlertStore, subject: string, send: Send = webPushSend) {
  async function sendAll(payload: PushPayload, opts: { urgency?: RequestOptions["urgency"]; only?: string } = {}): Promise<SendSummary> {
    const targets = store.data.subscriptions.filter((s) => opts.only === undefined || s.endpoint === opts.only);
    const body = JSON.stringify({ title: payload.title, body: payload.body, url: payload.url });
    const gone = new Set<string>();
    let sent = 0;
    let failed = 0;
    await Promise.all(
      targets.map(async (s) => {
        try {
          await send({ endpoint: s.endpoint, keys: s.keys }, body, {
            vapidDetails: { subject, ...store.data.vapid },
            TTL: TTL_SECONDS,
            urgency: opts.urgency ?? "normal",
            timeout: SEND_TIMEOUT_MS,
          });
          sent++;
        } catch (e) {
          failed++;
          const { WebPushError } = await import("web-push");
          const status = e instanceof WebPushError ? e.statusCode : undefined;
          if (status === 404 || status === 410) gone.add(s.endpoint);
          // The endpoint is a bearer capability: log the push service host only.
          else console.warn(`push to ${new URL(s.endpoint).host} failed: ${status ?? (e as Error).message}`);
        }
      }),
    );
    if (gone.size) {
      store.data.subscriptions = store.data.subscriptions.filter((s) => !gone.has(s.endpoint));
      await store.save().catch((e: Error) => console.warn(`alerts: cannot save: ${e.message}`));
    }
    return { sent, failed, removed: gone.size };
  }

  async function subscribe(sub: PushSubscription, device = UNKNOWN_DEVICE): Promise<void> {
    const rest = store.data.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
    const id = store.data.subscriptions.find((s) => s.endpoint === sub.endpoint)?.id ?? newSubscriptionId();
    const entry: StoredSubscription = { id, endpoint: sub.endpoint, keys: sub.keys, createdAt: Date.now(), device };
    // Oldest first: when the cap is reached, the oldest device is dropped.
    store.data.subscriptions = [...rest, entry].slice(-MAX_SUBSCRIPTIONS);
    await store.save();
  }

  /** Removes what `drop` matches; how many that were. */
  async function removeWhere(drop: (s: StoredSubscription) => boolean): Promise<number> {
    const before = store.data.subscriptions.length;
    store.data.subscriptions = store.data.subscriptions.filter((s) => !drop(s));
    const removed = before - store.data.subscriptions.length;
    if (removed) await store.save();
    return removed;
  }

  return {
    sendAll,
    subscribe,
    unsubscribe: async (endpoint: string) => (await removeWhere((s) => s.endpoint === endpoint)) > 0,
    remove: async (id: string) => (await removeWhere((s) => s.id === id)) > 0,
    removeAll: () => removeWhere(() => true),
    /** Every device but the one with this endpoint; without one, all. */
    removeOthers: (endpoint?: string) => removeWhere((s) => s.endpoint !== endpoint),
    /** Newest first. */
    list: (endpoint?: string): PushDevice[] =>
      store.data.subscriptions
        .map(({ id, device, createdAt, endpoint: e }) => ({ id, device, createdAt, current: e === endpoint }))
        .reverse(),
    isSubscribed: (endpoint: string) => store.data.subscriptions.some((s) => s.endpoint === endpoint),
    count: () => store.data.subscriptions.length,
  };
}
