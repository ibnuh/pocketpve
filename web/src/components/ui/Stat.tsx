import type { ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";
import type { UsageLevel } from "./Meter.tsx";

export interface StatProps {
  label: string;
  /** The number, already formatted (use lib/format.ts). */
  value: ReactNode;
  /** Small unit after the value ("%", "GiB"). */
  unit?: ReactNode;
  /** Secondary line under the value. */
  sub?: ReactNode;
  icon?: ReactNode;
  /** Colours the value when the metric is in a warning/critical band. */
  level?: UsageLevel;
  /** Meter or Sparkline pinned to the bottom of the tile. */
  children?: ReactNode;
  to?: string;
  className?: string;
}

const LEVEL: Record<UsageLevel, string> = { normal: "text-fg", warn: "text-warn", crit: "text-err" };

/** Metric tile: label, big tabular value, optional sub line and mini chart. */
export function Stat({ label, value, unit, sub, icon, level = "normal", children, to, className }: StatProps) {
  const cls = cx(
    "flex min-w-0 flex-col rounded-card border border-line bg-surface p-3",
    to && "pressable",
    className,
  );
  const body = (
    <>
      <div className="flex items-center gap-1.5 text-xs font-medium text-fg-2">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className={cx("num mt-1 flex items-baseline gap-1 truncate", LEVEL[level])}>
        <span className="text-26 font-semibold leading-8 tracking-[-0.02em]">{value}</span>
        {unit && <span className="text-sm font-medium text-fg-2">{unit}</span>}
      </div>
      {sub !== undefined && <div className="num min-h-4 truncate text-xs text-fg-2">{sub}</div>}
      {children && <div className="mt-auto pt-2">{children}</div>}
    </>
  );
  return to ? (
    <Link to={to} className={cls}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}
