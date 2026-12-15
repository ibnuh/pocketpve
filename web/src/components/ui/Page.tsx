import { ChevronLeft } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { cx } from "../../lib/cx.ts";
import { IconButton } from "./Button.tsx";

export interface PageProps {
  title: ReactNode;
  /** Small line under the title (status, counts, freshness). */
  subtitle?: ReactNode;
  /** Show a back button. A string is the fallback route when there is no history
   *  (deep link / PWA cold start), default "/". */
  back?: boolean | string;
  /** Right side of the header: IconButtons. */
  actions?: ReactNode;
  /** Sticky strip under the header (search, filter chips, tabs). */
  toolbar?: ReactNode;
  /** Wider content column for dashboards (two columns at >= 900 px). */
  wide?: boolean;
  /** Full-height, non-scrolling body with no padding (console, maps). */
  fill?: boolean;
  /** Remove the gutter and top padding (edge-to-edge lists directly under the header). */
  flush?: boolean;
  children?: ReactNode;
}

/** Screen scaffold: sticky safe-area aware header + content column. The document itself
 *  scrolls (so the router restores scroll position on back); the app shell adds the
 *  bottom padding for the tab bar. */
/** Landscape phones: keep the header and content out of the notch / rounded corners. The app
 *  shell sets --page-sal to 0 where its side rail already clears the left inset. */
const SAFE_X = "pl-[var(--page-sal,var(--sal))] pr-[var(--sar)]";

export function Page({ title, subtitle, back, actions, toolbar, wide, fill, flush, children }: PageProps) {
  const navigate = useNavigate();
  const column = wide ? "max-w-wide" : "max-w-page";

  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) void navigate(-1);
    else void navigate(typeof back === "string" ? back : "/", { replace: true });
  };

  return (
    <div className={cx(fill && "flex h-dvh flex-col")} data-page-fill={fill ? "" : undefined}>
      <header data-page-header className={cx("sticky top-0 z-30 border-b border-line bg-bg/85 pt-sat backdrop-blur-md", SAFE_X)}>
        <div className={cx("mx-auto flex h-header items-center gap-1", column, back ? "pl-1" : "pl-gutter", "pr-1")}>
          {back && <IconButton label="Back" icon={<ChevronLeft size={24} />} onClick={goBack} />}
          <div className="min-w-0 flex-1 py-1">
            <h1 className="truncate text-17 font-semibold leading-tight tracking-[-0.01em]">{title}</h1>
            {subtitle && <div className="truncate text-xs leading-tight text-fg-2">{subtitle}</div>}
          </div>
          <div className="flex shrink-0 items-center">{actions}</div>
          {!actions && <div className="w-3" />}
        </div>
        {toolbar && <div className={cx("mx-auto", column)}>{toolbar}</div>}
      </header>
      <div className={cx(SAFE_X, fill && "flex min-h-0 flex-1 flex-col")}>
        <main
          className={cx(
            "mx-auto w-full",
            column,
            fill ? "min-h-0 flex-1" : flush ? "pb-6" : "px-gutter pt-3 pb-6",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
