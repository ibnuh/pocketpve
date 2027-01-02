import { ArrowDown, ArrowUp } from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { hideCellText, showCellText } from "../../lib/cell-text.ts";
import { cx } from "../../lib/cx.ts";
import { useRowFill } from "../../lib/row-fill.ts";
import { openRowMenu, useRowKeys } from "../../lib/row-keys.ts";
import { sortRows, type Dir, type SortValue } from "../../lib/table-sort.ts";
import { Card } from "./Card.tsx";
import { FastLink } from "./FastLink.tsx";
import { Skeleton } from "./Skeleton.tsx";

export interface Column<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
  /** Makes the column sortable by this value. Numbers start with the largest. */
  sort?: (row: T) => SortValue;
  align?: "right";
  /** On the heading and the cells: a width (`w-32`), or when to show it (`hidden @5xl:table-cell`).
   *  The table is the `@container`. Columns without a width share what is left. */
  className?: string;
}

export interface DataTableProps<T> {
  /** Accessible name of the table. */
  label: string;
  /** undefined: still loading. */
  rows: readonly T[] | undefined;
  /** The first column names the row and carries its link. */
  columns: Column<T>[];
  rowKey: (row: T) => string;
  /** The whole row is a link to this. */
  to?: (row: T) => string | undefined;
  /** Without `to`: the whole row is a button. */
  onOpen?: (row: T) => void;
  /** Buttons at the end of the row (IconButton, `size-8`). */
  actions?: (row: T) => ReactNode;
  /** Width of the actions column. */
  actionsClass?: string;
  /** Right click on a row: open the menu of its "more" button. */
  onMenu?: (row: T) => void;
  /** A heading row above each run of rows with the same group, while no column sorts them. */
  group?: (row: T) => string;
  /** The column that sorts at first. Without it the rows keep the order they come in. */
  initialSort?: { key: string; dir: Dir };
  /** Fainter: switched off, not in use. */
  muted?: (row: T) => boolean;
  /** Rows drawn while loading. */
  skeleton?: number;
  /** There can be hundreds of rows: a screenful is drawn at once, the others right after. */
  long?: boolean;
  /** What a row shows that is not in the row itself, such as how long ago something was. */
  version?: (row: T) => string;
  className?: string;
}

const TH = "h-9 px-3 text-xs font-medium text-fg-2 first:pl-gutter last:pr-gutter";
const TD = "px-3 py-1.5 first:pl-gutter last:pr-gutter";
const cellClass = (c: Pick<Column<never>, "align" | "className">) => cx(TD, c.align === "right" && "num text-right", c.className);
/** A row's height with its line. */
const ROW_PX = 41;
/** Rows a long table gets in one go: a step that a poll or a key interrupts has little to do over. */
const MAX_STEP = 100;
/** Covers the row, so that a click or middle click anywhere on it opens it. */
const ROW_LINK = "block max-w-full truncate text-left text-14 font-medium after:absolute after:inset-0";

interface RowProps<T> extends Pick<DataTableProps<T>, "columns" | "onOpen" | "actions" | "onMenu"> {
  row: T;
  heading: string | undefined;
  href: string | undefined;
  off: boolean;
  version: string | undefined;
}

/** Drawn again only when it changed: its caller's `columns` and functions have to stay the same for that. */
const Row = memo(function Row<T>({ row, columns, heading, href, onOpen, actions, onMenu, off }: RowProps<T>) {
  return (
    <>
      {heading !== undefined && (
        <tr className="relative border-t border-line">
          {/* No colSpan: one over columns that are hidden for now would make them take room. */}
          <th scope="rowgroup" className="h-8 overflow-visible whitespace-nowrap px-gutter before:pointer-events-none before:absolute before:inset-0 before:bg-surface-2/50 text-left text-xs font-semibold text-fg-2">
            {heading}
          </th>
        </tr>
      )}
      <tr
        className={cx("relative h-10 border-t border-line has-[[data-row-link]:focus-visible]:bg-surface-2", (href || onOpen) && "pressable")}
        onMouseMove={showCellText}
        onMouseLeave={hideCellText}
        onContextMenu={onMenu && ((e) => openRowMenu(e, () => onMenu(row)))}
      >
        {columns.map((c, n) => (
          <td key={c.key} className={cx(cellClass(c), n > 0 && "truncate text-fg-2", off && "text-fg-3")}>
            {n > 0 ? (
              c.render(row)
            ) : href ? (
              <FastLink to={href} data-row-link className={ROW_LINK}>
                {c.render(row)}
              </FastLink>
            ) : onOpen ? (
              <button type="button" data-row-link onClick={() => onOpen(row)} className={ROW_LINK}>
                {c.render(row)}
              </button>
            ) : (
              <div className="truncate text-14 font-medium">{c.render(row)}</div>
            )}
          </td>
        ))}
        {actions && (
          <td className={cx(TD, "py-1 last:pr-2")}>
            {/* Above the row's link. An IconButton's own 36 px beats a plain `size-8`, hence the second one. */}
            <span className="relative z-10 flex items-center justify-end [&_.size-8]:size-8">{actions(row)}</span>
          </td>
        )}
      </tr>
    </>
  );
}) as <T>(props: RowProps<T>) => ReactNode;

/** A list as a table, for `desk:` screens (use `useDesk()`; the phone keeps its ListRows): sorted
 *  by its headings, one line per row, whole row clickable, j/k and arrows to move through it. */
export function DataTable<T>({ label, rows, columns, rowKey, to, onOpen, actions, actionsClass = "w-24", onMenu, group, initialSort, muted, skeleton = 5, long, version, className }: DataTableProps<T>) {
  const [sort, setSort] = useState(initialSort);
  useRowKeys();
  const by = sort && columns.find((c) => c.key === sort.key)?.sort;
  const shown = useMemo(() => (rows && by && sort ? sortRows(rows, by, sort.dir) : rows), [rows, by, sort]);
  const grouped = group && !by;

  /** First the natural way for the column, then the other, then the order the rows came in. */
  const onSort = (c: Column<T>) => {
    const sample = rows?.map((r) => c.sort?.(r)).find((v) => v !== undefined && v !== null);
    const first: Dir = typeof sample === "number" ? "desc" : "asc";
    setSort((cur) => (cur?.key !== c.key ? { key: c.key, dir: first } : cur.dir === first ? { key: c.key, dir: first === "asc" ? "desc" : "asc" } : initialSort?.key === c.key ? initialSort : undefined));
  };

  const all = useRowFill(long ? (shown?.length ?? 0) : 0, ROW_PX, MAX_STEP);
  const limit = long ? all : Infinity;

  return (
    <Card pad="none" className={cx("@container", className)}>
      <table className="w-full table-fixed text-13" aria-label={label} aria-busy={!rows || undefined}>
        <thead>
          <tr>
            {columns.map((c) => {
              const active = sort?.key === c.key;
              const Arrow = active && sort.dir === "desc" ? ArrowDown : ArrowUp;
              return (
                <th
                  key={c.key}
                  scope="col"
                  aria-sort={c.sort ? (active ? (sort.dir === "asc" ? "ascending" : "descending") : "none") : undefined}
                  className={cx(TH, c.align === "right" ? "text-right" : "text-left", c.className)}
                >
                  {c.sort ? (
                    <button
                      type="button"
                      onClick={() => onSort(c)}
                      className={cx("group/sort -mx-1.5 inline-flex h-7 max-w-full items-center gap-1 rounded-chip px-1.5 hover:bg-surface-2 hover:text-fg", c.align === "right" && "flex-row-reverse", active && "text-fg")}
                    >
                      <span className="truncate">{c.label}</span>
                      <Arrow size={13} className={cx("shrink-0", !active && "opacity-0 group-hover/sort:opacity-50")} aria-hidden />
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              );
            })}
            {actions && (
              <th scope="col" className={cx(TH, actionsClass)}>
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {!shown &&
            Array.from({ length: skeleton }, (_, i) => (
              <tr key={i} className="h-10 border-t border-line">
                {columns.map((c, n) => (
                  <td key={c.key} className={cellClass(c)}>
                    <Skeleton className={cx("h-3.5", n ? "w-2/3" : i % 2 ? "w-2/5" : "w-3/5", c.align === "right" && "ml-auto")} />
                  </td>
                ))}
                {actions && <td className={TD} />}
              </tr>
            ))}
          {shown?.slice(0, limit).map((row, i) => {
            const heading = grouped ? group(row) : undefined;
            const newGroup = heading !== undefined && (i === 0 || group!(shown[i - 1]!) !== heading);
            return <Row key={rowKey(row)} row={row} columns={columns} heading={newGroup ? heading : undefined} href={to?.(row)} onOpen={onOpen} actions={actions} onMenu={onMenu} off={!!muted?.(row)} version={version?.(row)} />;
          })}
        </tbody>
      </table>
      {shown && shown.length > limit && <div aria-hidden style={{ height: (shown.length - limit) * ROW_PX }} />}
    </Card>
  );
}
