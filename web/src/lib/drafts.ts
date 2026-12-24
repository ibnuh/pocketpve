/** What was chosen in the "new container" and "new VM" forms, so that leaving one (to fetch
 *  a template or an ISO) does not empty it. Per host, only what the user set: defaults are
 *  worked out again. In memory only (it can hold a root password), and dropped with the rest
 *  on sign-out and app lock (host-memory.ts). */
import { useCallback, useState } from "react";
import { getHostId } from "./host.ts";

export type DraftForm = "ct" | "vm";

const drafts = new Map<string, Map<string, unknown>>();
const id = (form: DraftForm) => `${getHostId() ?? ""}:${form}`;

export const hasDraft = (form: DraftForm): boolean => drafts.has(id(form));
export const readDraft = <T>(form: DraftForm, field: string): T | undefined => drafts.get(id(form))?.get(field) as T | undefined;
export function keepDraft(form: DraftForm, field: string, value: unknown): void {
  const draft = drafts.get(id(form)) ?? new Map<string, unknown>();
  drafts.set(id(form), draft.set(field, value));
}
export const dropDraft = (form: DraftForm): void => void drafts.delete(id(form));
export const forgetDrafts = (): void => drafts.clear();

/** `useState` that starts from the draft. `set` is the user's choice and is kept; `fill` is
 *  for a default that arrives with the data and is not. */
export function useDraftField<T>(form: DraftForm, field: string, initial: T) {
  const [value, fill] = useState<T>(() => readDraft<T>(form, field) ?? initial);
  const set = useCallback(
    (next: T | ((prev: T) => T)) =>
      fill((prev) => {
        const v = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        keepDraft(form, field, v);
        return v;
      }),
    [form, field],
  );
  return [value, set, fill] as const;
}
