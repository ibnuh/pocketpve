import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

/** What stands below something that is still loading. Until `ready` it keeps its place but is
 *  not drawn (nor focusable), so nothing on screen jumps when the content above turns out
 *  longer than its placeholder. `className="desk:visible"` where it stands beside it instead. */
export function After({ ready, className, children }: { ready: boolean; className?: string; children: ReactNode }) {
  return <div className={ready ? undefined : cx("invisible", className)}>{children}</div>;
}
