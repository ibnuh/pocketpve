import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { DASH } from "../../lib/format.ts";

export interface KeyValueItem {
  label: string;
  /** Missing values render as a dash. */
  value: ReactNode;
  /** Monospace value (ids, addresses, versions). */
  mono?: boolean;
  /** Allow the value to wrap over several lines instead of truncating. */
  wrap?: boolean;
  /** The value box takes the rest of the row, so it stays put when the value changes width. */
  grow?: boolean;
}

export interface KeyValueProps {
  items: (KeyValueItem | false | null | undefined)[];
  className?: string;
}

/** Definition list for "all the infos": label left, value right. Put it in a Card pad="none". */
export function KeyValue({ items, className }: KeyValueProps) {
  return (
    <dl className={cx("divide-y divide-line", className)}>
      {items.map((it) =>
        it ? (
          <div key={it.label} className="flex min-h-11 items-baseline justify-between gap-4 px-gutter py-2.5 dense:min-h-9 dense:py-1.5">
            <dt className="shrink-0 text-sm text-fg-2">{it.label}</dt>
            <dd
              tabIndex={-1}
              className={cx(
                "num min-w-0 select-text text-right text-sm",
                it.grow && "flex-1",
                it.mono && "font-mono text-13",
                it.wrap ? "break-words" : "truncate",
              )}
            >
              {it.value === undefined || it.value === null || it.value === "" ? DASH : it.value}
            </dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}
