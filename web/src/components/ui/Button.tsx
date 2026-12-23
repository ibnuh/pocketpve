import { LoaderCircle } from "lucide-react";
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-soft";
export type ButtonSize = "sm" | "md" | "lg";

const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-accent text-accent-fg hover:brightness-110 active:brightness-90",
  secondary: "bg-surface-2 text-fg border border-line hover:bg-surface-3 active:bg-surface-3",
  ghost: "text-fg hover:bg-surface-2 active:bg-surface-2",
  danger: "bg-err-solid text-white hover:brightness-110 active:brightness-90",
  "danger-soft": "bg-err-soft text-err hover:brightness-125 active:brightness-90",
};
const SIZE: Record<ButtonSize, string> = {
  // 36 px to look at, 44 px to touch (the ::before reaches 4 px above and below).
  sm: "relative h-9 px-3 text-sm gap-1.5 before:absolute before:-inset-y-1 before:inset-x-0",
  md: "h-touch px-4 text-15 gap-2",
  lg: "h-13 px-5 text-base gap-2",
};

/** The props of a button that also make sense on a link (aria-*, data-*, title, onClick...):
 *  the form-only ones are dropped. Event handlers are typed for the button but get the
 *  same events from the anchor. */
function linkProps({
  form: _form,
  formAction: _formAction,
  formEncType: _formEncType,
  formMethod: _formMethod,
  formNoValidate: _formNoValidate,
  formTarget: _formTarget,
  name: _name,
  value: _value,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement>): AnchorHTMLAttributes<HTMLAnchorElement> {
  return rest as AnchorHTMLAttributes<HTMLAnchorElement>;
}

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon element, e.g. <Play size={18} /> */
  icon?: ReactNode;
  loading?: boolean;
  full?: boolean;
  /** Render as a router link instead of a button (a disabled button while disabled or loading). */
  to?: string;
  children?: ReactNode;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  loading,
  full,
  to,
  className,
  children,
  disabled,
  type,
  ...rest
}: ButtonProps) {
  const cls = cx(
    "inline-flex select-none items-center justify-center rounded-control font-medium transition-[filter,background-color,opacity] duration-100",
    VARIANT[variant],
    SIZE[size],
    full ? "w-full min-w-0" : "shrink-0",
    (disabled || loading) && "opacity-45",
    className,
  );
  const body = (
    <>
      {loading ? <LoaderCircle size={18} className="animate-spin" aria-hidden /> : icon}
      {children !== undefined && <span className="truncate">{children}</span>}
    </>
  );
  if (to && !disabled && !loading) {
    return (
      <Link to={to} {...linkProps(rest)} className={cls}>
        {body}
      </Link>
    );
  }
  return (
    <button type={type ?? "button"} className={cls} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {body}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label"> {
  /** Accessible name (required: there is no visible text). */
  label: string;
  icon: ReactNode;
  variant?: "ghost" | "surface";
  to?: string;
}

/** 44 px square icon-only button. */
export function IconButton({ label, icon, variant = "ghost", to, className, type, ...rest }: IconButtonProps) {
  const cls = cx(
    "inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-2 transition-colors duration-100 hover:bg-surface-2 hover:text-fg active:bg-surface-2 active:text-fg disabled:opacity-40",
    variant === "surface" && "border border-line bg-surface-2",
    className,
  );
  if (to && !rest.disabled) {
    return (
      <Link to={to} title={label} {...linkProps(rest)} className={cls} aria-label={label}>
        {icon}
      </Link>
    );
  }
  return (
    <button type={type ?? "button"} title={label} {...rest} className={cls} aria-label={label}>
      {icon}
    </button>
  );
}
