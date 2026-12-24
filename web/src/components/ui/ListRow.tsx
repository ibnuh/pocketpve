import { ChevronRight } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { FastLink } from "./FastLink.tsx";

export interface ListRowProps {
  /** Icon / status dot on the left. */
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  /** Right aligned content: a value, a meter, a badge. */
  trailing?: ReactNode;
  chevron?: boolean;
  /** Makes the row a router link. */
  to?: string;
  /** Makes the row a button. */
  onClick?: () => void;
  /** Extra control rendered AFTER the tappable area (e.g. a "more" IconButton). It is a
   *  sibling of the link, never nested inside it. */
  action?: ReactNode;
  disabled?: boolean;
  /** Top-align leading/trailing for multi-line rows. */
  align?: "center" | "start";
  /** Keep title stacked above subtitle on wide desktop containers instead of splitting horizontally. */
  stackOnDesk?: boolean;
  /** Spread onto the tappable area (long-press handlers, aria). */
  pressProps?: HTMLAttributes<HTMLElement>;
  className?: string;
}

/** The row every list is made of. Min height 56 px; title and subtitle truncate. */
export function ListRow({
  leading,
  title,
  subtitle,
  trailing,
  chevron,
  to,
  onClick,
  action,
  disabled,
  align = "center",
  stackOnDesk,
  pressProps,
  className,
}: ListRowProps) {
  const interactive = !disabled && (to !== undefined || onClick !== undefined);
  const stack = align === "start" || !!stackOnDesk;
  const inner = cx(
    "flex min-h-14 min-w-0 flex-1 gap-3 py-2.5 pl-gutter text-left",
    !stack && "desk:@3xl:min-h-12 desk:@3xl:py-2",
    align === "center" ? "items-center" : "items-start",
    action ? "pr-1" : "pr-gutter",
    interactive && "pressable",
    pressProps && "no-callout",
    disabled && "opacity-50",
  );
  const body = (
    <>
      {leading !== undefined && <div className="flex shrink-0 items-center justify-center">{leading}</div>}
      <div className={cx("min-w-0 flex-1", !stack && "desk:@3xl:flex desk:@3xl:items-center desk:@3xl:gap-6")}>
        <div className={cx("truncate text-15 font-medium leading-snug", !stack && "desk:@3xl:w-2/5 desk:@3xl:shrink-0")}>{title}</div>
        {subtitle !== undefined && subtitle !== null && (
          <div className={cx("mt-0.5 truncate text-13 leading-snug text-fg-2", !stack && "desk:@3xl:mt-0 desk:@3xl:min-w-0 desk:@3xl:flex-1")}>
            {subtitle}
          </div>
        )}
      </div>
      {trailing !== undefined && <div className="shrink-0 text-right text-13 text-fg-2">{trailing}</div>}
      {chevron && <ChevronRight size={18} className="-mr-1 shrink-0 self-center text-fg-3" aria-hidden />}
    </>
  );
  return (
    <div className={cx("flex items-stretch desk:@container", className)}>
      {to !== undefined && !disabled ? (
        <FastLink to={to} className={inner} {...(pressProps as HTMLAttributes<HTMLAnchorElement>)}>
          {body}
        </FastLink>
      ) : onClick && !disabled ? (
        <button type="button" onClick={onClick} className={inner} {...(pressProps as HTMLAttributes<HTMLButtonElement>)}>
          {body}
        </button>
      ) : (
        <div className={inner} {...(pressProps as HTMLAttributes<HTMLDivElement>)}>
          {body}
        </div>
      )}
      {action && <div className="flex shrink-0 items-center pr-1">{action}</div>}
    </div>
  );
}
