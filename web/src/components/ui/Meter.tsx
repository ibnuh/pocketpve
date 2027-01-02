import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { formatPercent } from "../../lib/format.ts";

export type UsageLevel = "normal" | "warn" | "crit";

/** Threshold colouring shared by every usage display: >= 75 % warning, >= 90 % critical. */
export function usageLevel(value: number | undefined, warnAt = 0.75, critAt = 0.9): UsageLevel {
  if (value === undefined || !Number.isFinite(value)) return "normal";
  return value >= critAt ? "crit" : value >= warnAt ? "warn" : "normal";
}

const FILL: Record<UsageLevel, string> = { normal: "bg-accent", warn: "bg-warn", crit: "bg-err" };
const TEXT: Record<UsageLevel, string> = { normal: "text-fg", warn: "text-warn", crit: "text-err" };

/** What a bar shows of `value`: shared with the rows that draw theirs without React. */
export function meterLook(value: number | undefined, warnAt?: number, critAt?: number) {
  const known = value !== undefined && Number.isFinite(value);
  const v = known ? Math.min(1, Math.max(0, value)) : 0;
  return {
    now: known ? Math.round(v * 100) : undefined,
    text: known ? formatPercent(v) : "unknown",
    width: `${v > 0 ? Math.max(2, v * 100) : 0}%`,
    fill: FILL[usageLevel(v, warnAt, critAt)],
  };
}

export interface MeterProps {
  /** Fraction 0..1. undefined renders an empty track. */
  value: number | undefined;
  /** Accessible name, e.g. "Memory". */
  label?: string;
  warnAt?: number;
  critAt?: number;
  /** Force neutral colouring (for values where "high" is not a problem). */
  neutral?: boolean;
  size?: "sm" | "md";
  /** Must set a width when given (e.g. "w-16 shrink-0"); default is w-full. */
  className?: string;
}

/** Thin usage bar; the track keeps its size when the value is missing. No width transition:
 *  it costs a layout per frame for every bar on screen after every poll. */
export function Meter({ value, label, warnAt, critAt, neutral, size = "sm", className }: MeterProps) {
  const { now, text, width, fill } = meterLook(value, warnAt, critAt);
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={now}
      aria-valuetext={text}
      className={cx("overflow-hidden rounded-full bg-track", size === "sm" ? "h-1" : "h-1.5", className ?? "w-full")}
    >
      <div
        className={cx("h-full rounded-full", neutral ? FILL.normal : fill)}
        style={{ width }}
      />
    </div>
  );
}

export interface MeterRowProps extends Omit<MeterProps, "className" | "size"> {
  label: string;
  /** End of the label that stays in view when the label is cut short (the last part of a path). */
  tail?: string;
  /** Leading content before the label (icon, status dot). */
  leading?: ReactNode;
  /** Muted text after the label (storage type, mount point). */
  hint?: ReactNode;
  /** Text under the bar, left: usually "used / total". */
  detail?: ReactNode;
  /** Text under the bar, right. */
  detailRight?: ReactNode;
  className?: string;
}

/** Labelled usage line: "local-lvm  lvmthin ............ ⚠ 93%" + bar + "used / total".
 *  At warning/critical level the percentage gains an icon, so it is not colour alone. */
export function MeterRow({ label, tail, leading, hint, detail, detailRight, value, className, ...meter }: MeterRowProps) {
  const level = meter.neutral ? "normal" : usageLevel(value, meter.warnAt, meter.critAt);
  return (
    <div className={cx("min-w-0", className)}>
      <div className="mb-1.5 flex items-baseline gap-2">
        {leading}
        {tail ? (
          <span className="flex min-w-0 flex-1 text-15 font-medium">
            <span className="min-w-0 truncate">{label}</span>
            <span className="max-w-[75%] shrink-0 truncate">{tail}</span>
          </span>
        ) : (
          <span className="min-w-0 truncate text-15 font-medium">{label}</span>
        )}
        {hint && <span className="shrink-0 text-xs text-fg-3">{hint}</span>}
        <span className={cx("num ml-auto flex shrink-0 items-center gap-1 text-15 font-semibold desk:items-baseline", TEXT[level])}>
          {level !== "normal" && (
            <TriangleAlert size={14} className="desk:self-center" aria-label={level === "crit" ? "critical" : "warning"} />
          )}
          {formatPercent(value, 0)}
        </span>
      </div>
      <Meter value={value} label={tail ? label + tail : label} size="md" {...meter} />
      {(detail || detailRight) && (
        <div className="num mt-1.5 flex justify-between gap-3 text-xs text-fg-2">
          <span className="truncate">{detail}</span>
          <span className="shrink-0">{detailRight}</span>
        </div>
      )}
    </div>
  );
}
