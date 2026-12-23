/** The guest's `startup` property (`order=2,up=30,down=60`, or a bare order number): pure
 *  logic of editing it. Unknown parts are kept. Tested in startup.test.ts. */
import { joinParts, setPart, splitParts } from "./netconfig.ts";
import type { Part } from "./netconfig.ts";

export interface StartupForm {
  order: string;
  up: string;
  down: string;
}

const FIELDS = ["order", "up", "down"] as const;

/** A bare first number is the order. */
const named = (parts: Part[]): Part[] => parts.map((p, i) => (i === 0 && p.value === undefined && /^\d+$/.test(p.key) ? { key: "order", value: p.key } : p));

export function startupForm(raw: unknown): StartupForm {
  const parts = named(splitParts(raw === undefined || raw === null ? "" : String(raw)));
  const get = (key: string) => parts.find((p) => p.key === key)?.value ?? "";
  return { order: get("order"), up: get("up"), down: get("down") };
}

/** The new value ("" removes the key). Untouched parts are written as they were. */
export function startupValue(raw: unknown, form: StartupForm): string {
  const text = raw === undefined || raw === null ? "" : String(raw);
  const before = startupForm(text);
  if (FIELDS.every((k) => form[k].trim() === before[k])) return text;
  if (FIELDS.every((k) => !form[k].trim()) && named(splitParts(text)).every((p) => (FIELDS as readonly string[]).includes(p.key))) return "";
  let parts = named(splitParts(text));
  for (const k of FIELDS) if (form[k].trim() !== before[k]) parts = setPart(parts, k, form[k].trim() || undefined);
  return joinParts(parts);
}

export function startupErrors(form: StartupForm): Partial<Record<keyof StartupForm, string>> {
  const out: Partial<Record<keyof StartupForm, string>> = {};
  for (const k of FIELDS) {
    const v = form[k].trim();
    if (v && !/^\d{1,9}$/.test(v)) out[k] = "A whole number, or empty.";
  }
  return out;
}
