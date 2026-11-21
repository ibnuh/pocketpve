import { createStore, useStore } from "./store.ts";

export type ToastTone = "info" | "ok" | "error";
export interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  detail?: string;
}

const store = createStore<ToastItem[]>([]);
let seq = 0;

export function dismissToast(id: number): void {
  store.set((list) => list.filter((t) => t.id !== id));
}

/** Show a transient message above the bottom nav. Errors stay longer. */
export function toast(title: string, opts: { tone?: ToastTone; detail?: string; durationMs?: number } = {}): number {
  const id = ++seq;
  const tone = opts.tone ?? "info";
  const item: ToastItem = { id, tone, title };
  if (opts.detail) item.detail = opts.detail;
  store.set((list) => [...list.slice(-2), item]);
  setTimeout(() => dismissToast(id), opts.durationMs ?? (tone === "error" ? 7000 : 3500));
  return id;
}

export const useToasts = (): ToastItem[] => useStore(store);
