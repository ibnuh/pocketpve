import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { onTapStart } from "../../lib/press.ts";
import { rovingMove, rovingStop } from "../../lib/roving.ts";

export interface TabItem<T extends string> {
  value: T;
  label: ReactNode;
  /** Optional count shown after the label. null: one is coming, keep its room. */
  count?: number | null;
  /** Segmented only: shown but not selectable. */
  disabled?: boolean;
}

/** Arrow keys, Home and End select the target item and move focus to it (selection
 *  follows focus, as the items switch views or settings instantly). */
function useRoving<T extends string>(items: TabItem<T>[], value: T, onChange: (value: T) => void) {
  const disabled = items.map((it) => !!it.disabled);
  const stop = rovingStop(
    items.findIndex((it) => it.value === value),
    disabled,
  );
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(":scope > button")];
    const from = buttons.indexOf(e.target as HTMLButtonElement);
    if (from < 0) return;
    const to = rovingMove(e.key, from, disabled);
    if (to === undefined) return;
    e.preventDefault();
    buttons[to]?.focus();
    const target = items[to];
    if (target && target.value !== value) onChange(target.value);
  };
  return { tabIndex: (i: number) => (i === stop ? 0 : -1), onKeyDown };
}

export interface TabsProps<T extends string> {
  items: TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the group. */
  label: string;
  className?: string;
}

/** Underlined section tabs for detail pages (Summary / Snapshots / Backups ...).
 *  Scrolls horizontally when they do not fit. Put it in Page's `toolbar`. */
export function Tabs<T extends string>({ items, value, onChange, onPress, label, className }: TabsProps<T> & {
  /** A press that will probably select this tab: time to read what it shows (lib/ahead.ts). */
  onPress?: (value: T) => void;
}) {
  const roving = useRoving(items, value, onChange);
  const listRef = useRef<HTMLDivElement>(null);
  const shownRef = useRef<string>(undefined);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const [indicator, setIndicator] = useState<{ left: number; width: number; animate: boolean }>();
  const activeIndex = items.findIndex((it) => it.value === value);
  const itemsKey = items.map((it) => `${it.value}:${it.count === null ? "-" : (it.count ?? "")}`).join("|");

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;

    const updateOverflow = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };

    const measure = () => {
      const buttons = el.querySelectorAll<HTMLButtonElement>(":scope > button");
      const btn = buttons[activeIndex];
      if (!btn || btn.offsetWidth === 0) {
        setIndicator(undefined);
        return;
      }
      const inset = Math.min(12, btn.offsetWidth / 4);
      const left = btn.offsetLeft + inset;
      const width = Math.max(0, btn.offsetWidth - inset * 2);
      setIndicator((prev) => {
        if (prev && prev.left === left && prev.width === width) return prev;
        return { left, width, animate: prev !== undefined };
      });
    };

    // Centre the selected tab when it changes, on arrival (a link to a late tab) and when a
    // count arrives that shifts it; a strip the user scrolled is otherwise left alone.
    const shown = `${value}|${itemsKey}`;
    if (shownRef.current !== shown) {
      const first = shownRef.current === undefined;
      shownRef.current = shown;
      const btn = el.querySelectorAll<HTMLButtonElement>(":scope > button")[activeIndex];
      if (btn && el.scrollWidth > el.clientWidth) {
        el.scrollTo?.({ left: btn.offsetLeft - (el.clientWidth - btn.offsetWidth) / 2, behavior: first ? "instant" : "smooth" });
      }
    }

    updateOverflow();
    measure();

    const onScroll = () => updateOverflow();
    el.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        updateOverflow();
        measure();
      });
      ro.observe(el);
      const btn = el.querySelectorAll<HTMLButtonElement>(":scope > button")[activeIndex];
      if (btn) ro.observe(btn);
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [activeIndex, itemsKey, value]);

  const mask =
    overflow.left && overflow.right
      ? "linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%)"
      : overflow.left
        ? "linear-gradient(to right, transparent 0, black 28px, black 100%)"
        : overflow.right
          ? "linear-gradient(to right, black 0, black calc(100% - 28px), transparent 100%)"
          : undefined;

  return (
    <div className={cx("relative", className)} style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}>
      <div
        ref={listRef}
        role="tablist"
        aria-label={label}
        onKeyDown={roving.onKeyDown}
        className="no-scrollbar relative flex gap-1 overflow-x-auto px-2"
      >
        {items.map((it, i) => {
          const active = it.value === value;
          return (
            <button
              key={it.value}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={roving.tabIndex(i)}
              onPointerDown={onPress && !active ? (e) => onTapStart(e, () => onPress(it.value)) : undefined}
              onClick={() => onChange(it.value)}
              className={cx(
                "relative h-touch shrink-0 px-3 text-sm font-medium transition-colors",
                active ? "text-fg" : "text-fg-2 hover:text-fg",
              )}
            >
              {it.label}
              {it.count !== undefined && <span className={cx("num ml-1.5 text-fg-3", it.count === null && "invisible")}>{it.count ?? 0}</span>}
              {active && !indicator && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-accent" />}
            </button>
          );
        })}
        {indicator && (
          <span
            aria-hidden
            className={cx(
              "pointer-events-none absolute bottom-0 left-0 h-0.5 rounded-full bg-accent",
              indicator.animate && "transition-[transform,width] duration-200 ease-out",
            )}
            style={{ transform: `translateX(${indicator.left}px)`, width: indicator.width }}
          />
        )}
      </div>
    </div>
  );
}

/** Compact segmented control for 2 to 4 mutually exclusive options (CPU | Memory). */
export function Segmented<T extends string>({ items, value, onChange, label, className }: TabsProps<T>) {
  const roving = useRoving(items, value, onChange);
  const groupRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number; animate: boolean }>();
  const activeIndex = items.findIndex((it) => it.value === value);
  const itemsKey = items.map((it) => `${it.value}:${it.count ?? ""}:${it.disabled ? 1 : 0}`).join("|");

  useLayoutEffect(() => {
    const el = groupRef.current;
    if (!el) return;

    const measure = () => {
      const btn = el.querySelectorAll<HTMLButtonElement>(":scope > button")[activeIndex];
      if (!btn || btn.offsetWidth === 0 || btn.offsetHeight === 0) {
        setPill(undefined);
        return;
      }
      const left = btn.offsetLeft;
      const top = btn.offsetTop;
      const width = btn.offsetWidth;
      const height = btn.offsetHeight;
      setPill((prev) => {
        if (prev && prev.left === left && prev.top === top && prev.width === width && prev.height === height) return prev;
        return { left, top, width, height, animate: prev !== undefined };
      });
    };

    measure();

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
      const btn = el.querySelectorAll<HTMLButtonElement>(":scope > button")[activeIndex];
      if (btn) ro.observe(btn);
    }

    return () => ro?.disconnect();
  }, [activeIndex, itemsKey]);

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label={label}
      onKeyDown={roving.onKeyDown}
      className={cx("relative inline-flex rounded-control bg-surface-2 p-0.5", className)}
    >
      {pill && (
        <span
          aria-hidden
          className={cx(
            "pointer-events-none absolute left-0 top-0 rounded-[8px] bg-surface shadow-sm ring-1 ring-line",
            pill.animate && "transition-[transform,width] duration-200 ease-out",
          )}
          style={{
            transform: `translate(${pill.left}px, ${pill.top}px)`,
            width: pill.width,
            height: pill.height,
          }}
        />
      )}
      {items.map((it, i) => {
        const active = it.value === value;
        return (
          <button
            key={it.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={roving.tabIndex(i)}
            disabled={it.disabled}
            onClick={() => onChange(it.value)}
            className={cx(
              "relative z-10 h-8 min-w-14 flex-1 rounded-[8px] px-3 text-13 font-medium transition-colors before:absolute before:-inset-y-1.5 before:inset-x-0 disabled:opacity-40",
              active ? (pill ? "text-fg" : "bg-surface text-fg shadow-sm ring-1 ring-line") : "text-fg-2 hover:text-fg",
            )}
          >
            {it.label}
            {it.count !== undefined && <span className={cx("num ml-1 text-fg-3", it.count === null && "invisible")}>{it.count ?? 0}</span>}
          </button>
        );
      })}
    </div>
  );
}
