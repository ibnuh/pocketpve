import { ChevronDown } from "lucide-react";
import { useId } from "react";
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { cx } from "../../lib/cx.ts";

const CONTROL =
  "w-full rounded-control border border-line-strong bg-surface-2 px-3 text-fg placeholder:text-fg-3 outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-accent/30 disabled:opacity-50";

interface FieldShellProps {
  id: string;
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string | undefined;
  children: ReactNode;
}

function FieldShell({ id, label, hint, error, className, children }: FieldShellProps) {
  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="mb-1.5 block text-13 font-medium text-fg-2">
          {label}
        </label>
      )}
      {children}
      {error ? (
        <p id={`${id}-msg`} role="alert" tabIndex={-1} className="mt-1.5 select-text text-13 text-err">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-msg`} className="mt-1.5 text-13 text-fg-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "size"> {
  label?: ReactNode;
  hint?: ReactNode;
  /** Error text (e.g. ApiError.errors[field]); also sets aria-invalid. */
  error?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  mono?: boolean;
  /** Element rendered inside the field on the right (show/hide button, unit). */
  trailing?: ReactNode;
}

export function TextField({ label, hint, error, value, onChange, onEnter, mono, trailing, className, id, ...rest }: TextFieldProps) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <FieldShell id={fid} label={label} hint={hint} error={error} className={className}>
      <div className="relative">
        <input
          id={fid}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onEnter ? (e) => e.key === "Enter" && onEnter() : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || hint ? `${fid}-msg` : undefined}
          className={cx(CONTROL, "h-field", mono && "font-mono", trailing ? "pr-12" : "", error ? "border-err" : "")}
          {...rest}
        />
        {trailing && <div className="absolute inset-y-0 right-0.5 flex items-center">{trailing}</div>}
      </div>
    </FieldShell>
  );
}

export interface TextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "value"> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  mono?: boolean;
}

export function Textarea({ label, hint, error, value, onChange, mono, className, id, rows = 4, ...rest }: TextareaProps) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <FieldShell id={fid} label={label} hint={hint} error={error} className={className}>
      <textarea
        id={fid}
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={error || hint ? `${fid}-msg` : undefined}
        className={cx(CONTROL, "block py-2.5 leading-snug", mono && "font-mono pointer-fine:text-sm", error ? "border-err" : "")}
        {...rest}
      />
    </FieldShell>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  value: T;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  disabled?: boolean;
  /** Compact inline variant without a label row (toolbars); pass aria-label via `label` + `compact`. */
  compact?: boolean;
  className?: string;
}

/** Native select (best picker on phones) with kit styling. */
export function Select<T extends string>({ label, hint, error, value, onChange, options, disabled, compact, className }: SelectProps<T>) {
  const fid = useId();
  const chevron = <ChevronDown size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-fg-3" aria-hidden />;
  const select = (
    <select
      id={fid}
      value={value}
      disabled={disabled}
      aria-label={compact && typeof label === "string" ? label : undefined}
      onChange={(e) => onChange(e.target.value as T)}
      className={cx(
        CONTROL,
        "appearance-none pr-9",
        // Touch screens keep the base 16px (iOS zooms the page into a smaller control on focus).
        compact ? "h-9 dense:h-8 rounded-full dense:rounded-control border-line bg-surface pl-3 font-medium text-fg-2 pointer-fine:text-13" : "h-field",
        error ? "border-err" : "",
      )}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>
          {o.label}
        </option>
      ))}
    </select>
  );
  // A native select cannot carry the kit's before-inset hit layer, so the compact
  // variant's wrapper is a label instead: its padding is the 44px+ hit band around the
  // 36px control (negative margins keep the layout height at 36), and a label's box
  // forwards a tap to the select it names.
  const control = compact ? (
    <label htmlFor={fid} className="relative -my-2 block py-2">
      {select}
      {chevron}
    </label>
  ) : (
    <div className="relative">
      {select}
      {chevron}
    </div>
  );
  if (compact) return <div className={className}>{control}</div>;
  return (
    <FieldShell id={fid} label={label} hint={hint} error={error} className={className}>
      {control}
    </FieldShell>
  );
}

export interface SwitchProps {
  label: ReactNode;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

/** Full-width labelled toggle row (min 52 px). */
export function Switch({ label, description, checked, onChange, disabled, className }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx("flex min-h-13 w-full items-center gap-4 py-2 text-left dense:min-h-10 dense:py-1.5 disabled:opacity-50", className)}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-15 font-medium dense:text-14">{label}</span>
        {description && <span className="block text-13 leading-snug text-fg-2">{description}</span>}
      </span>
      <span
        className={cx(
          "relative h-7 w-12 shrink-0 dense:h-5 dense:w-9 rounded-full transition-colors duration-150",
          checked ? "bg-accent" : "bg-surface-3",
        )}
        aria-hidden
      >
        <span
          className={cx(
            "absolute top-0.5 left-0.5 size-6 rounded-full dense:size-4 bg-white shadow transition-transform duration-150",
            checked && "translate-x-5 dense:translate-x-4",
          )}
        />
      </span>
    </button>
  );
}
