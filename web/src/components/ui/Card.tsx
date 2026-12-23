import type { HTMLAttributes, ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";

export type CardTone = "default" | "warn" | "err" | "ok" | "accent";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Inner padding. Lists use "none" and let rows pad themselves. */
  pad?: "none" | "sm" | "md" | "lg";
  /** Semantic border tint and subtle surface accent. */
  tone?: CardTone;
  /** Stronger elevation shadow for prominent surfaces. */
  elevated?: boolean;
}

const TONE: Record<CardTone, string> = {
  default: "border-line bg-surface",
  warn: "border-warn/35 bg-[color-mix(in_srgb,var(--warn)_5%,var(--surface))]",
  err: "border-err/35 bg-[color-mix(in_srgb,var(--err)_5%,var(--surface))]",
  ok: "border-ok/35 bg-[color-mix(in_srgb,var(--ok)_5%,var(--surface))]",
  accent: "border-accent/35 bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface))]",
};

/** Surface container. Put ListRows inside with pad="none" + the `divide-y divide-line` it adds. */
export function Card({ pad = "md", tone = "default", elevated, className, children, ...rest }: CardProps) {
  return (
    <div
      className={cx(
        "rounded-card border",
        TONE[tone],
        elevated ? "shadow-pop" : "shadow-card",
        elevated && tone === "default" && "border-line-strong",
        pad === "lg" && "p-6",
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
