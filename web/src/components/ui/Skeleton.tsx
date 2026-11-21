import { cx } from "../../lib/cx.ts";

/** Loading placeholder block. Size it with classes: <Skeleton className="h-4 w-24" />. */
export function Skeleton({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <div aria-hidden style={style} className={cx("animate-shimmer rounded-chip bg-surface-3", className)} />;
}

/** Placeholder for a list inside a Card pad="none": same height as real ListRows. */
export function SkeletonRows({ count = 5 }: { count?: number }) {
  return (
    <div role="status" aria-label="Loading" className="divide-y divide-line">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex min-h-14 items-center gap-3 px-gutter py-2.5">
          <Skeleton className="size-3 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className={i % 2 ? "h-3.5 w-2/5" : "h-3.5 w-3/5"} />
            <Skeleton className="h-3 w-1/3" />
          </div>
          <Skeleton className="h-3.5 w-12" />
        </div>
      ))}
    </div>
  );
}
