import { useMemo } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { fitTags } from "../../lib/fit-tags.ts";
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
        "tap-area inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-13 font-medium transition-colors dense:h-8 dense:rounded-control dense:px-2.5",
        selected ? "border-transparent bg-fg text-bg dense:bg-surface-3 dense:text-fg" : "border-line bg-surface text-fg-2 hover:bg-surface-2 hover:text-fg",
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
  /** Host tag style (colour map, ordering). Without it the PVE default colours apply. */
  tagStyle?: TagStyle;
}

/** Small static label for PVE tags, coloured like the Proxmox web UI draws it (see tagColor). IP
 *  addresses render in monospace without a fill so they read as data, not as a category. */
export const Tag = ({ children, tagStyle }: TagProps) => tagSpan(children, tagStyle);

/** A tag as the one element it is: a long list has thousands. */
function tagSpan(text: string, tagStyle: TagStyle | undefined) {
  const ip = isIpTag(text);
  const color = ip || tagStyle?.pending ? undefined : tagColor(text, tagStyle);
  return (
    <span
      key={text}
      className={cx(
        "max-w-full shrink-0 truncate",
        ip ? "num h-[18px] font-mono text-2xs leading-[18px] text-fg-2" : "h-4 rounded-[4px] px-1 text-10 leading-4 font-medium",
        !ip && !color && "bg-surface-3 text-fg-2",
      )}
      style={color && { backgroundColor: color.bg, color: color.fg }}
    >
      {text}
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
  const items = [...ips, ...rest].map((t) => tagSpan(t, tagStyle));
  if (inline) return <>{items}</>;
  return <span className={cx("flex min-w-0 flex-wrap items-center gap-1", className)}>{items}</span>;
}

/** Pixels between tags, and around the text in one. */
const TAG_GAP = 4;
const TAG_PAD = 8;

const textWidths = new Map<string, number>();
let canvas: CanvasRenderingContext2D | null | undefined;
let tagFont: string | undefined;
/** The font of a tag, at the chosen text size. Read once for all rows drawn in one go. */
function readTagFont(): string {
  if (!tagFont) {
    const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--text-scale")) || 1;
    tagFont = `500 ${10 * scale}px ${getComputedStyle(document.body).fontFamily}`;
    queueMicrotask(() => (tagFont = undefined));
  }
  return tagFont;
}

/** The width of a tag's or count's text. Asked of a canvas: reading it off the page would lay out
 *  the list once per row. */
function textWidth(text: string): number {
  const font = readTagFont();
  const key = `${font}|${text}`;
  let width = textWidths.get(key);
  if (width === undefined) {
    canvas ??= document.createElement("canvas").getContext("2d");
    if (canvas) canvas.font = font;
    width = canvas ? Math.ceil(canvas.measureText(text).width) + 1 : text.length * 6;
    textWidths.set(key, width);
  }
  return width;
}

/** A guest's tags on one line `room` px wide, for tables, where every row is as high as the next:
 *  those that fit, and how many more there are. Addresses are not among them (`ipTags`). */
export function TagLine({ tags, tagStyle, room }: { tags: string[]; tagStyle?: TagStyle; room: number }) {
  const shown = useMemo(() => orderTags(tags.filter((t) => !isIpTag(t)), tagStyle ?? DEFAULT_TAG_STYLE), [tags, tagStyle]);
  if (!shown.length) return null;
  const fit = fitTags(shown.map((t) => textWidth(t) + TAG_PAD), room, TAG_GAP, textWidth(`+${shown.length}`));
  const more = shown.length - fit;
  return (
    <span className="flex min-w-0 items-center gap-1 overflow-hidden" data-full={more ? shown.join(", ") : undefined}>
      {shown.slice(0, fit).map((t) => (
        // Only one that is wider than the column on its own gives way.
        <span key={t} className={cx("flex", fit === 1 ? "min-w-0" : "shrink-0")}>
          {tagSpan(t, tagStyle)}
        </span>
      ))}
      {more > 0 && (
        <span className="num shrink-0 text-10 font-medium text-fg-3">
          <span aria-hidden>+{more}</span>
          <span className="sr-only">{shown.slice(fit).join(", ")}</span>
        </span>
      )}
    </span>
  );
}
