import { Search, X } from "lucide-react";
import { useRef } from "react";
import { cx } from "../../lib/cx.ts";

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Called when the field loses focus (Enter blurs it too) — flush a debounced value. */
  onBlur?: () => void;
  placeholder?: string;
  /** Accessible name; defaults to the placeholder. */
  label?: string;
  className?: string;
}

/** Search field with a clear button. Controlled; for a URL-backed query use `useDebouncedUrlParam` and pass its flush as `onBlur`. */
export function SearchInput({ value, onChange, onBlur, placeholder = "Search", label, className }: SearchInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className={cx("relative", className)}>
      <Search size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" aria-hidden />
      <input
        ref={ref}
        type="search"
        inputMode="search"
        enterKeyHint="search"
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        className="h-touch w-full appearance-none rounded-control border border-line bg-surface pl-10 pr-11 text-fg outline-none placeholder:text-fg-3 focus:border-accent focus:ring-2 focus:ring-accent/30 [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange("");
            ref.current?.focus();
          }}
          className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-fg-3 active:text-fg"
        >
          <X size={18} />
        </button>
      )}
    </div>
  );
}
