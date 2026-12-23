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
const dismissTimers = new Map<number, ReturnType<typeof setTimeout>>();
const removeTimers = new Map<number, ReturnType<typeof setTimeout>>();
let seq = 0;

function clearTimers(id: number): void {
  const dt = dismissTimers.get(id);
  if (dt !== undefined) {
    clearTimeout(dt);
    dismissTimers.delete(id);
  }
  const rt = removeTimers.get(id);
  if (rt !== undefined) {
    clearTimeout(rt);
    removeTimers.delete(id);
  }
}

function removeToast(id: number): void {
  clearTimers(id);
  store.set((list) => list.filter((t) => t.id !== id));
}

export function dismissToast(id: number): void {
  const dt = dismissTimers.get(id);
  if (dt !== undefined) {
    clearTimeout(dt);
    dismissTimers.delete(id);
  }
  if (removeTimers.has(id)) return;
  if (!store.get().some((t) => t.id === id)) return;
  store.set((list) => list.map((t) => (t.id === id ? { ...t, closing: true } : t)));
  removeTimers.set(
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
    for (const old of evicted) clearTimers(old.id);
    const kept = new Set(active.slice(-2).map((t) => t.id));
    return [...list.filter((t) => t.closing || kept.has(t.id)), item];
  });
  const defaultDuration = tone === "error" ? 7000 : opts.action ? 5000 : 3500;
  dismissTimers.set(
    id,
    setTimeout(() => dismissToast(id), opts.durationMs ?? defaultDuration),
  );
  return id;
}

export const useToasts = (): ToastItem[] => useStore(store);
