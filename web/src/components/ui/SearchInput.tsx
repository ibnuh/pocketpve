import { Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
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

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

/** Search field with a clear button; "/" focuses it from anywhere on the page. Controlled; for a URL-backed query use `useDebouncedUrlParam` and pass its flush as `onBlur`. */
export function SearchInput({ value, onChange, onBlur, placeholder = "Search", label, className }: SearchInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el || e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(EDITABLE)) return;
      // An open dialog owns the keyboard: only a search field inside it may answer.
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog && !dialog.contains(el)) return;
      e.preventDefault();
      el.focus();
      el.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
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
        className="peer h-touch w-full appearance-none rounded-control border border-line bg-surface pl-10 pr-11 text-fg outline-none placeholder:text-fg-3 focus:border-accent focus:ring-2 focus:ring-accent/30 [&::-webkit-search-cancel-button]:hidden"
      />
      {!value && (
        <kbd className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded-[4px] border border-line-strong px-1.5 font-mono text-11 leading-4 text-fg-3 desk:pointer-fine:block peer-focus:hidden!" aria-hidden>
          /
        </kbd>
      )}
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
