import { Minus, Plus } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

export interface StepperProps {
  label: ReactNode;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  /** Plain step, or a function for uneven grids (memory). */
  step?: number | ((value: number, dir: 1 | -1) => number);
  /** Rendered value ("4 GiB", "unlimited"). */
  format?: (value: number) => string;
  /** One-tap values shown under the stepper. */
  quick?: { value: number; label: string }[];
  /** Small text right of the label ("applies now"). */
  badge?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  disabled?: boolean;
}

const BTN =
  "pressable flex size-touch shrink-0 items-center justify-center rounded-control border border-line-strong bg-surface-2 text-fg disabled:opacity-40";

/** Number control for a phone: big − / + buttons around the value, plus quick values. */
export function Stepper({ label, value, onChange, min, max, step = 1, format, quick, badge, hint, error, disabled }: StepperProps) {
  const id = useId();
  const move = (dir: 1 | -1) => {
    const next = typeof step === "function" ? step(value, dir) : Math.round((value + dir * step) * 1000) / 1000;
    onChange(Math.min(max, Math.max(min, next)));
  };
  const shown = format ? format(value) : String(value);
  return (
    <div role="group" aria-labelledby={`${id}-l`}>
      <div className="mb-1.5 flex items-baseline gap-2">
        <span id={`${id}-l`} className="text-13 font-medium text-fg-2">
          {label}
        </span>
        {badge && <span className="ml-auto text-2xs text-fg-3">{badge}</span>}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className={BTN} aria-label="Decrease" disabled={disabled || value <= min} onClick={() => move(-1)}>
          <Minus size={18} aria-hidden />
        </button>
        <output
          aria-live="polite"
          className={cx(
            "num flex h-touch min-w-0 flex-1 items-center justify-center rounded-control border bg-surface-2 text-17 font-semibold",
            error ? "border-err" : "border-line",
            disabled && "opacity-50",
          )}
        >
          {shown}
        </output>
        <button type="button" className={BTN} aria-label="Increase" disabled={disabled || value >= max} onClick={() => move(1)}>
          <Plus size={18} aria-hidden />
        </button>
      </div>
      {quick && quick.length > 0 && (
        <div className="no-scrollbar -mx-gutter mt-2 flex gap-1.5 overflow-x-auto px-gutter" aria-label="Quick values">
          {quick.map((q) => (
            <button
              key={q.value}
              type="button"
              disabled={disabled}
              aria-pressed={q.value === value}
              onClick={() => onChange(q.value)}
              className={cx(
                // 36px tall (42px wide for a one-digit label) with a 44px+ hit area:
                // the before layer reaches 4px further than the chip on every side,
                // still clear of the neighbour chip across the 6px gap.
                "pressable num relative h-9 shrink-0 rounded-full border px-4 text-13 font-medium disabled:opacity-40 before:absolute before:-inset-y-1 before:-inset-x-0.5",
                q.value === value ? "border-accent bg-accent-soft text-accent" : "border-line bg-surface-2 text-fg-2",
              )}
            >
              {q.label}
            </button>
          ))}
        </div>
      )}
      {error ? (
        <p role="alert" tabIndex={-1} className="mt-1.5 select-text text-13 text-err">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1.5 text-13 text-fg-3">{hint}</p>
      ) : null}
    </div>
  );
}
