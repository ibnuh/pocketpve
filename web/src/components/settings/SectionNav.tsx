import { useEffect, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { cx } from "../../lib/cx.ts";
import { scrollMotion } from "../../lib/media.ts";
import { onTapStart } from "../../lib/press.ts";
import type { TabItem } from "../ui/index.ts";

const ITEM = "flex min-h-touch w-full items-center rounded-control px-3 text-left text-14";

/** The headings that are drawn now, as links to jump by. */
function useHeadings(content: RefObject<HTMLElement | null>): HTMLHeadingElement[] {
  const [headings, setHeadings] = useState<HTMLHeadingElement[]>([]);
  useEffect(() => {
    const el = content.current;
    if (!el) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const now = [...el.querySelectorAll<HTMLHeadingElement>("section h2")].filter((h) => h.textContent && getComputedStyle(h).visibility !== "hidden");
      setHeadings((was) => (was.length === now.length && was.every((h, i) => h === now[i]) ? was : now));
    };
    read();
    const observer = new MutationObserver(() => (frame ||= requestAnimationFrame(read)));
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [content]);
  return headings;
}

const jumpTo = (heading: HTMLElement) => {
  const header = document.querySelector("[data-page-header]")?.getBoundingClientRect().height ?? 0;
  window.scrollTo({ top: window.scrollY + heading.getBoundingClientRect().top - header - 16, behavior: scrollMotion() });
};

/** The settings sections as a list beside their content, at `desk:`: the tabs, then what the
 *  chosen one holds. The latter stand last, so that nothing moves as they arrive. */
export function SectionNav<T extends string>({
  items,
  value,
  onChange,
  onPress,
  content,
}: {
  items: TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  onPress: (value: T) => void;
  content: RefObject<HTMLElement | null>;
}) {
  const headings = useHeadings(content);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const at = items.findIndex((it) => it.value === value);
    const to = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : undefined;
    if (to === undefined) return;
    e.preventDefault();
    const index = (to + items.length) % items.length;
    e.currentTarget.querySelectorAll("button")[index]?.focus();
    onChange(items[index]!.value);
  };
  return (
    <div className="sticky top-[calc(var(--spacing-header)+var(--sat)+1.25rem)] w-48 shrink-0">
      <div role="tablist" aria-label="Settings sections" aria-orientation="vertical" onKeyDown={onKeyDown} className="space-y-0.5">
        {items.map((it) => {
          const active = it.value === value;
          return (
            <button
              key={it.value}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onPointerDown={active ? undefined : (e) => onTapStart(e, () => onPress(it.value))}
              onClick={() => onChange(it.value)}
              className={cx(ITEM, "font-medium", active ? "bg-accent-soft text-accent" : "pressable text-fg-2 hover:bg-surface-2 hover:text-fg")}
            >
              {it.label}
            </button>
          );
        })}
      </div>
      {headings.length > 1 && (
        <nav aria-label="On this page" className="mt-3 space-y-0.5 border-t border-line pt-3">
          {headings.map((h, i) => (
            <button key={i} type="button" onClick={() => jumpTo(h)} className={cx(ITEM, "pressable text-13 text-fg-2 hover:bg-surface-2 hover:text-fg")}>
              <span className="truncate">{h.textContent}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
