import { createStore, useStore } from "./store.ts";

export type ToastTone = "info" | "ok" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  detail?: string;
  action?: ToastAction;
  /** True while the brief exit animation runs before removal from the store. */
  closing?: boolean;
}

export interface ToastOptions {
  tone?: ToastTone;
  detail?: string;
  durationMs?: number;
  action?: ToastAction;
}

const EXIT_MS = 180;
const store = createStore<ToastItem[]>([]);
/** One timer per toast: until it closes, then until it is gone. */
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let seq = 0;

function clearTimer(id: number): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

function removeToast(id: number): void {
  clearTimer(id);
  store.set((list) => list.filter((t) => t.id !== id));
}

export function dismissToast(id: number): void {
  const item = store.get().find((t) => t.id === id);
  if (!item || item.closing) return;
  clearTimer(id);
  store.set((list) => list.map((t) => (t.id === id ? { ...t, closing: true } : t)));
  timers.set(
    id,
    setTimeout(() => removeToast(id), EXIT_MS),
  );
}

/** Show a transient message above the bottom nav. Errors and action toasts stay longer. */
export function toast(title: string, opts: ToastOptions = {}): number {
  const id = ++seq;
  const tone = opts.tone ?? "info";
  const item: ToastItem = { id, tone, title };
  if (opts.detail) item.detail = opts.detail;
  if (opts.action) item.action = opts.action;
  store.set((list) => {
    const active = list.filter((t) => !t.closing);
    const evicted = active.slice(0, Math.max(0, active.length - 2));
    for (const old of evicted) clearTimer(old.id);
    const kept = new Set(active.slice(-2).map((t) => t.id));
    return [...list.filter((t) => t.closing || kept.has(t.id)), item];
  });
  const defaultDuration = tone === "error" ? 7000 : opts.action ? 5000 : 3500;
  timers.set(
    id,
    setTimeout(() => dismissToast(id), opts.durationMs ?? defaultDuration),
  );
  return id;
}

export const useToasts = (): ToastItem[] => useStore(store);
