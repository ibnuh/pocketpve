import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { isIpTag } from "../../lib/guests.ts";
import { DEFAULT_TAG_STYLE, orderTags, tagColor, type TagStyle } from "../../lib/tag-colors.ts";

export interface ChipProps {
  selected?: boolean;
  onClick?: () => void;
  /** Count after the label. null: one is coming, keep its room. */
  count?: number | null;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** Toggleable filter chip (36 px tall with an enlarged 44 px hit area). */
export function Chip({ selected, onClick, count, icon, children, className }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={selected ?? false}
      onClick={onClick}
      className={cx(
        "tap-area inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-13 font-medium transition-colors",
        selected ? "border-transparent bg-fg text-bg" : "border-line bg-surface text-fg-2 hover:bg-surface-2 hover:text-fg",
        className,
      )}
    >
      {icon}
      {children}
      {count !== undefined && <span className={cx("num", selected ? "opacity-70" : "text-fg-3", count === null && "invisible")}>{count ?? 0}</span>}
    </button>
  );
}

export interface TagProps {
  children: string;
  /** Force monospace. By default IP-looking tags are detected automatically. */
  mono?: boolean;
  /** Host tag style (colour map, ordering). Without it the PVE default colours apply. */
  tagStyle?: TagStyle;
  className?: string;
}

/** Small static label for PVE tags, coloured exactly like the Proxmox web UI draws it. IP
 *  addresses render in monospace without a fill so they read as data, not as a category. */
export function Tag({ children, mono, tagStyle, className }: TagProps) {
  const ip = mono ?? isIpTag(children);
  const color = ip || tagStyle?.pending ? undefined : tagColor(children, tagStyle);
  return (
    <span
      className={cx(
        "inline-flex max-w-full shrink-0 items-center",
        ip ? "num h-[18px] font-mono text-2xs text-fg-2" : "h-4 rounded-[4px] px-1 text-10 leading-none font-medium",
        !ip && !color && "bg-surface-3 text-fg-2",
        className,
      )}
      style={color && { backgroundColor: color.bg, color: color.fg }}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

export interface TagListProps {
  tags: string[];
  tagStyle?: TagStyle;
  /** Render the tags straight into the parent's flex row (no wrapper of its own). */
  inline?: boolean;
  className?: string;
}

/** Every tag of a guest, wrapping onto more lines rather than cutting any off. IP tags lead;
 *  the rest follow PVE's order (alphabetical unless `tag-style` says `ordering=config`). */
export function TagList({ tags, tagStyle, inline, className }: TagListProps) {
  if (tags.length === 0) return null;
  const ips = tags.filter((t) => isIpTag(t));
  const rest = orderTags(
    tags.filter((t) => !isIpTag(t)),
    tagStyle ?? DEFAULT_TAG_STYLE,
  );
  const items = [...ips, ...rest].map((t) => (
    <Tag key={t} tagStyle={tagStyle}>
      {t}
    </Tag>
  ));
  if (inline) return <>{items}</>;
  return <span className={cx("flex min-w-0 flex-wrap items-center gap-1", className)}>{items}</span>;
}
