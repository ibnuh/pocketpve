import { cx } from "../../lib/cx.ts";
import { statusTone } from "../../lib/guests.ts";
import type { Tone } from "../../lib/guests.ts";

export const TONE_TEXT: Record<Tone, string> = {
  ok: "text-ok",
  off: "text-off",
  paused: "text-paused",
  warn: "text-warn",
  err: "text-err",
  accent: "text-accent",
};
export const TONE_SOFT: Record<Tone, string> = {
  ok: "bg-ok-soft text-ok",
  off: "bg-off-soft text-fg-2",
  paused: "bg-paused-soft text-paused",
  warn: "bg-warn-soft text-warn",
  err: "bg-err-soft text-err",
  accent: "bg-accent-soft text-accent",
};

export interface StatusDotProps {
  /** A PVE status ("running", "stopped", "paused", ...) or an explicit tone. */
  status?: string;
  tone?: Tone;
  size?: number;
  className?: string;
  /** Beside a word that says the same: not read out. */
  decorative?: boolean;
}

/** Status glyph whose SHAPE changes with the state, so it never relies on colour alone:
 *  running = filled disc, stopped = hollow ring, paused = two bars, problem = triangle. */
export function StatusDot({ status, tone, size = 12, className, decorative }: StatusDotProps) {
  const t = tone ?? statusTone(status);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      className={cx("shrink-0", TONE_TEXT[t], className)}
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": status ?? t })}
    >
      {t === "ok" || t === "accent" ? (
        <circle cx="6" cy="6" r="4.5" fill="currentColor" />
      ) : t === "off" ? (
        <circle cx="6" cy="6" r="3.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
      ) : t === "paused" ? (
        <path d="M3 2h2.2v8H3zM6.8 2H9v8H6.8z" fill="currentColor" />
      ) : (
        <path d="M6 1.2 11.2 10.5H.8z" fill="currentColor" />
      )}
    </svg>
  );
}

export interface StatusBadgeProps {
  status?: string;
  tone?: Tone;
  /** Text override (defaults to the status). */
  label?: string;
  className?: string;
}

/** Glyph + word. A pill only for a state to notice; the normal one ("ok") is plain text. */
export function StatusBadge({ status, tone, label, className }: StatusBadgeProps) {
  const t = tone ?? statusTone(status);
  return (
    <span
      className={cx(
        "inline-flex h-6 items-center gap-1.5 text-xs",
        t === "ok" ? "text-fg-2" : cx("rounded-full px-2 font-medium", TONE_SOFT[t]),
        className,
      )}
    >
      <StatusDot tone={t} size={9} decorative />
      {label ?? status ?? "unknown"}
    </span>
  );
}
