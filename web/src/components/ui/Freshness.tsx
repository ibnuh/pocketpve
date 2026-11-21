import { memo, useCallback, useSyncExternalStore } from "react";
import { cx } from "../../lib/cx.ts";
import { formatAge } from "../../lib/format.ts";
import { createTicker } from "../../lib/ticker.ts";

export interface FreshnessProps {
  /** `query.dataUpdatedAt` (ms). */
  updatedAt: number | undefined;
  /** `query.isError`: the last poll failed, the data on screen is stale. */
  stale?: boolean;
  /** Only show once the data is older than this (default: always show). */
  afterMs?: number;
  className?: string;
}

/** One 10 s clock for every Freshness on screen (the label moves in 10 s steps at most),
 *  paused while the app is hidden. */
const clock = createTicker(10_000);

/** "updated 10 s ago" label that ticks. Turns amber when the last poll failed. */
export const Freshness = memo(function Freshness({ updatedAt, stale, afterMs = 0, className }: FreshnessProps) {
  // The snapshot is the label itself, so a tick that does not change it renders nothing.
  // A poll can land between two ticks: never read the clock as older than the data.
  const label = useSyncExternalStore(
    clock.subscribe,
    useCallback(() => {
      if (!updatedAt) return null;
      const now = Math.max(clock.read(), updatedAt);
      if (!stale && now - updatedAt < afterMs) return null;
      return formatAge(updatedAt, now);
    }, [updatedAt, stale, afterMs]),
  );
  if (label === null) return null;
  return (
    <span className={cx("num", stale ? "text-warn" : "text-fg-3", className)}>
      {stale ? "stale · " : ""}updated {label}
    </span>
  );
});
