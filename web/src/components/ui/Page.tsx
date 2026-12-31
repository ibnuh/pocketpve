import { ChevronLeft, Search } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { cx } from "../../lib/cx.ts";
import { useDesk } from "../../lib/media.ts";
import { openQuickSwitcher } from "../../lib/quick-open.ts";
import { HostScope } from "../HostSwitcher.tsx";
import { IconButton } from "./Button.tsx";
import { FastLink } from "./FastLink.tsx";

/** Sections that show one host: their phone and tablet header names it (see HostScope). */
const HOST_SECTIONS = ["/guests", "/storage", "/tasks", "/node", "/backups"];

export interface PageProps {
  title: ReactNode;
  /** Small line under the title (status, counts, freshness). "" keeps the line while it loads. */
  subtitle?: ReactNode;
  /** Show a back button. A string is the fallback route when there is no history
   *  (deep link / PWA cold start), default "/". */
  back?: boolean | string;
  /** Where this screen belongs. At `desk:` a link to it stands before the title, in place of the
   *  back button. */
  parent?: { label: string; to: string };
  /** The desktop sidebar links here directly, so the back button is dropped at `desk:`. */
  inSidebar?: boolean;
  /** Buttons that come and go: left of the search button, so that nothing moves when one does. */
  leadingActions?: ReactNode;
  /** Right side of the header: IconButtons. */
  actions?: ReactNode;
  /** Show the quick-search / command palette button on mobile and tablet (< desk).
   *  Defaults to true on top-level non-back, non-fill pages; pass false to opt out. */
  quickSearch?: boolean;
  /** Sticky strip under the header (search, filter chips, tabs). */
  toolbar?: ReactNode;
  /** Wider content column for dashboards (two columns at >= 900 px). */
  wide?: boolean;
  /** Use the full desktop width (>= 1200 px); below that `wide` decides as usual. `wide` pages
   *  always do. Leave it off for forms and settings, which read better in a narrow column. */
  desk?: boolean;
  /** Full-height, non-scrolling body with no padding (console, maps). */
  fill?: boolean;
  /** Remove the gutter and top padding (edge-to-edge lists directly under the header). */
  flush?: boolean;
  /** A new key gives the body a new element: for a tab whose toolbar is taller, so that the
   *  swap does not count as the old body moving down. */
  bodyKey?: string;
  /** Nothing of the body is drawn yet, though it is there and loads: the toolbar may still grow. */
  bodyHidden?: boolean;
  children?: ReactNode;
}

/** Screen scaffold: sticky safe-area aware header + content column. The document itself
 *  scrolls (so the router restores scroll position on back); the app shell adds the
 *  bottom padding for the tab bar. */
/** Landscape phones: keep the header and content out of the notch / rounded corners. The app
 *  shell sets --page-sal to 0 where its side rail already clears the left inset. */
const SAFE_X = "pl-[var(--page-sal,var(--sal))] pr-[var(--sar)]";

export function Page({ title, subtitle, back, parent, inSidebar, leadingActions, actions, quickSearch, toolbar, wide, desk, fill, flush, bodyKey, bodyHidden, children }: PageProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isDesk = useDesk();
  const showSearch = !isDesk && (quickSearch ?? (!back && !fill));
  const section = isDesk || fill ? undefined : HOST_SECTIONS.find((p) => pathname === p || pathname.startsWith(`${p}/`));
  const hasRight = showSearch || !!actions || !!leadingActions;
  const column = cx(wide ? "max-w-wide" : "max-w-page", (wide || desk) && "desk:max-w-desk");

  const crumb = isDesk ? parent : undefined;
  const showBack = back && !crumb;

  // The document is titled after the screen: what a screen reader says on arrival, and what
  // tells the entries of the browser's history apart. Read off the heading, which may hold more
  // than a string and fills in as data arrives.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const name = heading.current?.textContent?.trim();
    if (name) document.title = `${name} · PocketPVE`;
  });
  useEffect(() => () => void (document.title = "PocketPVE"), []);

  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) void navigate(-1);
    else void navigate(typeof back === "string" ? back : "/", { replace: true });
  };

  return (
    <div className={cx(fill && "flex h-dvh flex-col")} data-page-fill={fill ? "" : undefined}>
      <header data-page-header className={cx("sticky top-0 z-30 border-b border-line bg-bg/85 pt-sat backdrop-blur-md", SAFE_X)}>
        <div className={cx("mx-auto flex h-header items-center gap-1", column, showBack ? (inSidebar ? "pl-1 desk:pl-8" : "pl-1 desk:pl-5") : "pl-gutter desk:pl-8", "pr-1 desk:pr-6")}>
          {showBack && <IconButton label="Back" icon={<ChevronLeft size={24} />} onClick={goBack} {...(inSidebar ? { className: "desk:hidden" } : {})} />}
          <div className="min-w-0 flex-1 py-1">
            <div className="flex min-w-0 items-baseline gap-2">
              {crumb && (
                <nav aria-label="Breadcrumb" className="flex shrink-0 items-baseline gap-2 text-xl leading-tight text-fg-3">
                  <FastLink to={crumb.to} className="text-fg-2 hover:text-fg">
                    {crumb.label}
                  </FastLink>
                  <span aria-hidden>/</span>
                </nav>
              )}
              <h1 ref={heading} className="min-w-0 truncate has-[button]:overflow-visible text-17 font-semibold leading-tight tracking-[-0.01em] desk:text-xl">{title}</h1>
            </div>
            {(section || subtitle || subtitle === "") && (
              <div className={cx("mt-0.5 flex min-w-0 items-center text-xs leading-tight text-fg-2", section === pathname ? "gap-1.5" : "gap-1", "[&:has(>div:only-child:empty)]:hidden")}>
                {section && <HostScope menu={pathname === section} more={!!subtitle} />}
                {(subtitle || subtitle === "") && <div className="min-w-0 truncate">{subtitle || "\u00a0"}</div>}
              </div>
            )}
          </div>
          {/* A box of its own: a shared one would move its left edge when a button comes. */}
          {leadingActions && <div className="-mr-1 flex shrink-0 items-center empty:hidden">{leadingActions}</div>}
          <div className="flex shrink-0 items-center">
            {showSearch && (
              <IconButton
                label="Search or run command"
                icon={<Search size={20} />}
                onClick={openQuickSwitcher}
                aria-haspopup="dialog"
              />
            )}
            {actions}
          </div>
          {!hasRight && <div className="w-3" />}
        </div>
        {toolbar && <div className={cx("mx-auto desk:px-4", column)}>{toolbar}</div>}
      </header>
      <div key={bodyKey} className={cx(SAFE_X, bodyHidden && "invisible", fill && "flex min-h-0 flex-1 flex-col")}>
        <main
          className={cx(
            "mx-auto w-full",
            column,
            fill ? "min-h-0 flex-1" : flush ? "pb-6 desk:px-4" : "px-gutter pt-3 pb-6 desk:px-8 desk:pt-5",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
