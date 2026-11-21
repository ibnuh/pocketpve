import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

export interface TabItem<T extends string> {
  value: T;
  label: ReactNode;
  /** Optional count shown after the label. */
  count?: number;
  /** Segmented only: shown but not selectable. */
  disabled?: boolean;
}

export interface TabsProps<T extends string> {
  items: TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the group. */
  label: string;
  className?: string;
}

/** Underlined section tabs for detail pages (Summary / Snapshots / Backups ...).
 *  Scrolls horizontally when they do not fit. Put it in Page's `toolbar`. */
export function Tabs<T extends string>({ items, value, onChange, label, className }: TabsProps<T>) {
  return (
    <div role="tablist" aria-label={label} className={cx("no-scrollbar flex gap-1 overflow-x-auto px-2", className)}>
      {items.map((it) => {
        const active = it.value === value;
        return (
          <button
            key={it.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(it.value)}
            className={cx(
              "relative h-touch shrink-0 px-3 text-sm font-medium transition-colors",
              active ? "text-fg" : "text-fg-2",
            )}
          >
            {it.label}
            {it.count !== undefined && <span className="num ml-1.5 text-fg-3">{it.count}</span>}
            {active && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-accent" />}
          </button>
        );
      })}
    </div>
  );
}

/** Compact segmented control for 2-4 mutually exclusive options (CPU | Memory). */
export function Segmented<T extends string>({ items, value, onChange, label, className }: TabsProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cx("inline-flex rounded-control bg-surface-2 p-0.5", className)}
    >
      {items.map((it) => {
        const active = it.value === value;
        return (
          <button
            key={it.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={it.disabled}
            onClick={() => onChange(it.value)}
            className={cx(
              "relative h-8 min-w-14 flex-1 rounded-[8px] px-3 text-13 font-medium transition-colors before:absolute before:-inset-y-1.5 before:inset-x-0 disabled:opacity-40",
              active ? "bg-surface text-fg shadow-sm ring-1 ring-line" : "text-fg-2",
            )}
          >
            {it.label}
            {it.count !== undefined && <span className="num ml-1 text-fg-3">{it.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
