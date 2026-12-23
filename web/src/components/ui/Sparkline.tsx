import { memo, useId } from "react";
import { cx } from "../../lib/cx.ts";
import type { UsageLevel } from "./Meter.tsx";

export interface SparklineProps {
  /** Samples, oldest first. null/undefined are gaps. */
  data: readonly (number | null | undefined)[];
  /** Fixed scale. Defaults: min 0, max = the largest sample (at least `floor`). */
  min?: number;
  max?: number;
  /** Lower bound for the automatic max, so a flat idle series does not look dramatic. */
  floor?: number;
  height?: number;
  /** Token colour: chart-1 (accent) by default. */
  color?: "accent" | "ok" | "warn" | "err" | "fg-2";
  /** Optional usage threshold band; overrides color for warn/crit. */
  level?: UsageLevel;
  /** Describes the trend for screen readers, e.g. "CPU last hour". */
  label: string;
  className?: string;
}

const COLOR = {
  accent: "text-accent",
  ok: "text-ok",
  warn: "text-warn",
  err: "text-err",
  "fg-2": "text-fg-2",
} as const;

/** Tiny inline trend (plain SVG, no chart library, no axes). Pair it with the current
 *  value as text; it is decoration plus trend, not a precise reading. */
export const Sparkline = memo(function Sparkline({
  data,
  min = 0,
  max,
  floor = 0,
  height = 28,
  color = "accent",
  level,
  label,
  className,
}: SparklineProps) {
  const id = useId();
  const W = 100;
  const H = 100;
  const values = data.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const top = max ?? Math.max(floor, ...values, min + 1e-9);
  const span = top - min || 1;
  const n = data.length;
  const resolvedColor = level === "crit" ? "err" : level === "warn" ? "warn" : color;

  // Build one path per run of consecutive samples so gaps stay gaps.
  const runs: string[] = [];
  const areas: string[] = [];
  let run: [number, number][] = [];
  let lastPoint: [number, number] | undefined;
  const flush = () => {
    if (run.length > 1) {
      const line = run.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)} ${y.toFixed(2)}`).join("");
      const first = run[0];
      const last = run[run.length - 1];
      runs.push(line);
      if (first && last) areas.push(`${line}L${last[0].toFixed(2)} ${H}L${first[0].toFixed(2)} ${H}Z`);
    }
    run = [];
  };
  data.forEach((v, i) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return flush();
    const x = n > 1 ? (i / (n - 1)) * W : W;
    const y = H - Math.min(1, Math.max(0, (v - min) / span)) * (H - 6) - 3;
    lastPoint = [x, y];
    run.push([x, y]);
  });
  flush();

  return (
    <span
      role="img"
      aria-label={label}
      className={cx("relative block w-full", COLOR[resolvedColor], className)}
      style={{ height }}
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        className="block size-full overflow-visible"
      >
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {runs.length === 0 ? (
          <line x1="0" x2={W} y1={H - 3} y2={H - 3} stroke="var(--track)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        ) : (
          <>
            {areas.map((d, i) => (
              <path key={`a${i}`} d={d} fill={`url(#${id})`} />
            ))}
            {runs.map((d, i) => (
              <path
                key={`l${i}`}
                d={d}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </>
        )}
      </svg>
      {lastPoint && (
        <svg
          aria-hidden="true"
          viewBox="-4 -4 8 8"
          width={8}
          height={8}
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 overflow-visible"
          style={{ left: `${lastPoint[0]}%`, top: `${lastPoint[1]}%` }}
        >
          <circle cx={0} cy={0} r={2.2} fill="currentColor" />
        </svg>
      )}
    </span>
  );
});
