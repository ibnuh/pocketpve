import { Suspense, lazy } from "react";
import { Skeleton } from "./Skeleton.tsx";

export interface MarkdownProps {
  text: string;
  className?: string;
  /** Clips long text (px) behind a "Show all" toggle. */
  collapsedHeight?: number;
}

// marked and DOMPurify are about 30 KB gzipped and only notes use them: load on demand.
const Impl = lazy(() => import("./MarkdownImpl.tsx"));

/** Sanitised Markdown (Proxmox notes). The renderer loads with the first note shown. */
export function Markdown(props: MarkdownProps) {
  return (
    <Suspense fallback={<Skeleton className="h-4 w-2/3" />}>
      <Impl {...props} />
    </Suspense>
  );
}
