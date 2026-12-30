import { cx } from "../../lib/cx.ts";

/** Loading placeholder block. Size it with classes: <Skeleton className="h-4 w-24" />. */
export function Skeleton({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <div aria-hidden style={style} className={cx("animate-skeleton rounded-chip bg-surface-3", className)} />;
}

/** Placeholder for a KeyValue: same height as its rows. */
export function SkeletonKeyValue({ count = 3, className }: { count?: number; className?: string }) {
  return (
    <div role="status" aria-label="Loading" className={cx("divide-y divide-line", className)}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex min-h-11 items-center dense:min-h-9 justify-between gap-4 px-gutter">
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className={i % 2 ? "h-3.5 w-16" : "h-3.5 w-28"} />
        </div>
      ))}
    </div>
  );
}

/** Placeholder for MeterRows in `px-gutter py-3`: same height. */
export function SkeletonMeters({ count = 4 }: { count?: number }) {
  return (
    <div role="status" aria-label="Loading" className="divide-y divide-line">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="px-gutter py-3">
          {/* The no-break spaces give each line the height of the text it stands for. */}
          <div className="mb-1.5 flex items-center justify-between text-15">
            &nbsp;
            <Skeleton className={i % 2 ? "h-3.5 w-24" : "h-3.5 w-32"} />
            <Skeleton className="h-3.5 w-9" />
          </div>
          <Skeleton className="h-1.5 w-full rounded-full" />
          <div className="mt-1.5 flex items-center justify-between text-xs">
            &nbsp;
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-20" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Placeholder for a list inside a Card pad="none": same height as real ListRows. */
export function SkeletonRows({ count = 5 }: { count?: number }) {
  return (
    <div role="status" aria-label="Loading" className="divide-y divide-line">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex min-h-14 items-center gap-3 px-gutter py-2.5 desk:@3xl:min-h-12 desk:@3xl:py-2 dense:@3xl:min-h-10 dense:@3xl:py-1.5">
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
