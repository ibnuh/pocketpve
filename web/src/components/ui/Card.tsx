import type { HTMLAttributes, ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Inner padding. Lists use "none" and let rows pad themselves. */
  pad?: "none" | "sm" | "md";
}

/** Surface container. Put ListRows inside with pad="none" + the `divide-y divide-line` it adds. */
export function Card({ pad = "md", className, children, ...rest }: CardProps) {
  return (
    <div
      className={cx(
        "rounded-card border border-line bg-surface",
        pad === "md" && "p-4",
        pad === "sm" && "p-3",
        pad === "none" && "divide-y divide-line overflow-hidden",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface SectionProps {
  /** Small caps heading above the content. */
  title?: ReactNode;
  /** Right side of the heading row: a count, a link or a small control. */
  action?: ReactNode;
  /** Shortcut for a "See all" style link on the right. */
  to?: string;
  toLabel?: string;
  className?: string;
  children?: ReactNode;
}

/** Titled group with consistent vertical rhythm (mb-5). */
export function Section({ title, action, to, toLabel = "See all", className, children }: SectionProps) {
  return (
    <section className={cx("mb-5", className)}>
      {(title || action || to) && (
        <div className="mb-2 flex min-h-6 items-center justify-between gap-3 px-1">
          <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-fg-2">{title}</h2>
          {action}
          {to && (
            <Link to={to} className="-my-3 inline-flex min-h-touch items-center text-13 font-medium text-accent">
              {toLabel}
            </Link>
          )}
        </div>
      )}
      {children}
    </section>
  );
}
