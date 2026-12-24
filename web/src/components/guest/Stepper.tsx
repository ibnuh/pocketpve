import { Minus, Plus } from "lucide-react";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { cx } from "../../lib/cx.ts";
import { fromTyped, toTyped } from "./resources.ts";
import type { TypedUnit } from "./resources.ts";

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
  /** How the value is typed into the field. */
  unit?: TypedUnit;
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
export function Stepper({ label, value, onChange, min, max, step = 1, format, unit = {}, quick, badge, hint, error, disabled }: StepperProps) {
  const id = useId();
  const move = (dir: 1 | -1) => {
    const next = typeof step === "function" ? step(value, dir) : Math.round((value + dir * step) * 1000) / 1000;
    onChange(Math.min(max, Math.max(min, next)));
  };
  const shown = format ? format(value) : String(value);
  // What is in the field while it is being typed in; applied on Enter or on leaving it.
  const [draft, setDraft] = useState<string>();
  const commit = () => {
    if (draft === undefined) return;
    setDraft(undefined);
    if (draft === toTyped(value, unit)) return;
    const next = fromTyped(draft, unit, min, max);
    if (next !== undefined && next !== value) onChange(next);
  };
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
        <div
          className={cx(
            "flex h-touch min-w-0 flex-1 items-center rounded-control border bg-surface-2 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30",
            error ? "border-err" : "border-line",
            disabled && "opacity-50",
          )}
        >
          <input
            type="text"
            inputMode={unit.decimal ? "decimal" : "numeric"}
            enterKeyHint="done"
            autoComplete="off"
            aria-labelledby={`${id}-l`}
            aria-invalid={error ? true : undefined}
            disabled={disabled}
            value={draft ?? shown}
            // Escape undoes the typing here before it closes a sheet.
            data-keeps-escape={draft !== undefined && draft !== toTyped(value, unit) ? true : undefined}
            onFocus={(e) => {
              flushSync(() => setDraft(toTyped(value, unit)));
              e.target.select();
            }}
            // A mouse would put the caret where it was released and lose the selection.
            onMouseUp={(e) => e.preventDefault()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              } else if (e.key === "Escape" && e.currentTarget.dataset.keepsEscape) {
                e.preventDefault();
                e.stopPropagation();
                setDraft(toTyped(value, unit));
              }
            }}
            className="num h-full w-full min-w-0 rounded-control bg-transparent text-center text-17 font-semibold text-fg outline-none"
          />
          {draft !== undefined && unit.suffix && (
            <span aria-hidden className="pr-3 text-sm text-fg-3">
              {unit.suffix}
            </span>
          )}
          <output aria-live="polite" className="sr-only">
            {shown}
          </output>
        </div>
        <button type="button" className={BTN} aria-label="Increase" disabled={disabled || value >= max} onClick={() => move(1)}>
          <Plus size={18} aria-hidden />
        </button>
      </div>
      {quick && quick.length > 0 && (
        <div className="no-scrollbar -mx-gutter -mb-1 mt-1 flex gap-1.5 overflow-x-auto px-gutter py-1" aria-label="Quick values">
          {quick.map((q) => (
            <button
              key={q.value}
              type="button"
              disabled={disabled}
              aria-pressed={q.value === value}
              onClick={() => onChange(q.value)}
              className={cx(
                "pressable num tap-area h-9 shrink-0 rounded-full border px-4 text-13 font-medium disabled:opacity-40",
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
