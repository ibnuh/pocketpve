import { ArrowDown, ArrowUp, Check, Ellipsis, Lock, Minus, ShieldCheck, SquareTerminal } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { headerState, selectable } from "../../lib/bulk.ts";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatPercent, formatUptime, ratio } from "../../lib/format.ts";
import { CPU_LEVELS, MEM_LEVELS, sameGuestRow } from "../../lib/guest-row.ts";
import type { GuestSort, SortDir } from "../../lib/guest-sort.ts";
import { GUEST_KIND, guestName, guestPath, isRunning, parseTags } from "../../lib/guests.ts";
import { useDense } from "../../lib/media.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, type useSession } from "../../lib/queries.ts";
import { openRowMenu, useRowKeys } from "../../lib/row-keys.ts";
import { StartButton } from "./StartButton.tsx";
import type { TagStyle } from "../../lib/tag-colors.ts";
import { Card, IconButton, Meter, StatusDot, TagList } from "../ui/index.ts";

const TH = "h-10 dense:h-9 px-3 text-left text-xs font-medium text-fg-2 first:pl-gutter last:pr-2";
const TD = "px-3 py-1.5 dense:py-1 first:pl-gutter last:pr-2";
/** A row with its line. */
const ROW_HEIGHT = 49;
const DENSE_ROW_HEIGHT = 41;
/** The checkbox column; the name follows it closely. */
const SELECT_CELL = "w-12 pl-1.5 pr-0";

function SortHeader({ value, sort, dir, onSort, className, children }: { value: GuestSort; sort: GuestSort; dir: SortDir; onSort: (s: GuestSort) => void; className?: string; children: ReactNode }) {
  const active = sort === value;
  const Arrow = dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"} className={cx(TH, className)}>
      <button type="button" onClick={() => onSort(value)} className={cx("-mx-1.5 inline-flex h-7 items-center gap-1 rounded-chip px-1.5 hover:bg-surface-2 hover:text-fg", active && "text-fg")}>
        {children}
        <Arrow size={13} className={active ? "" : "invisible"} aria-hidden />
      </button>
    </th>
  );
}

function Usage({ value, label, text, textClass, warnAt, critAt }: { value: number | undefined; label: string; text?: string; textClass?: string; warnAt: number; critAt: number }) {
  return (
    <div className="flex items-center gap-2.5">
      <Meter value={value} label={label} warnAt={warnAt} critAt={critAt} className="w-12 shrink-0 @5xl:w-16" />
      <span className="num w-10 shrink-0 text-right">{formatPercent(value)}</span>
      {text && <span className={cx("num hidden truncate text-fg-3", textClass)}>{text}</span>}
    </div>
  );
}

/** A checkbox with a 36 px hit area, above the row's stretched link. The input itself takes
 *  the click, so it sees shift. */
function SelectBox({ label, checked, mixed = false, onChange }: { label: string; checked: boolean; mixed?: boolean; onChange: (checked: boolean, shift: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  });
  const on = checked || mixed;
  const Mark = mixed ? Minus : Check;
  return (
    <span className="relative z-10 flex size-9 select-none dense:size-8 items-center justify-center">
      <input
        ref={ref}
        type="checkbox"
        aria-label={label}
        checked={checked}
        onChange={(e) => onChange(e.target.checked, (e.nativeEvent as MouseEvent).shiftKey === true)}
        className="peer absolute inset-0 cursor-pointer opacity-0"
      />
      <span
        className={cx(
          "pointer-events-none flex size-[18px] items-center justify-center rounded-[5px] border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent",
          on ? "border-accent bg-accent text-accent-fg" : "border-line-strong bg-surface-2 peer-hover:border-fg-3",
        )}
        aria-hidden
      >
        {on && <Mark size={13} strokeWidth={3} />}
      </span>
    </span>
  );
}

// The table is `@container`: columns come and go with the room it has, so names stay readable.
// A cluster's extra Node column pays for itself by delaying the ones worth least.
const ROOM = {
  host: { memText: "@5xl:inline", memCol: "w-32 @5xl:w-64", uptime: "" },
  cluster: { memText: "@7xl:inline", memCol: "w-32 @5xl:w-36 @7xl:w-64", uptime: "hidden @5xl:table-cell" },
};
const room = (showNode: boolean) => ROOM[showNode ? "cluster" : "host"];

interface RowProps {
  g: GuestResource;
  isProtected: boolean;
  showNode: boolean;
  /** Consoles are refused (read-only server). */
  noConsole: boolean;
  /** Power actions are refused (read-only server, protected guest). */
  noStart: boolean;
  onMore: (id: string) => void;
  tagStyle: TagStyle;
  selected: boolean;
  onSelect: (id: string, checked: boolean, shift: boolean) => void;
  address?: string;
}

// The whole row is one real link (the name's `after:` layer covers it), so middle click and
// "open in new tab" work; the buttons sit above that layer.
function GuestTableRow({ g, isProtected, showNode, noConsole, noStart, onMore, tagStyle, selected, onSelect, address }: RowProps) {
  const running = isRunning(g);
  const name = guestName(g);
  return (
    <tr
      className={cx("relative border-t border-line text-13 has-[[data-row-link]:focus-visible]:bg-surface-2", selected ? "bg-accent-soft" : "pressable")}
      onContextMenu={(e) => openRowMenu(e, () => onMore(g.id))}
    >
      <td className={SELECT_CELL}>
        {selectable(g) && <SelectBox label={`Select ${name}`} checked={selected} onChange={(checked, shift) => onSelect(g.id, checked, shift)} />}
      </td>
      <td className={cx(TD, "pl-1")}>
        <span className="flex min-w-0 items-center gap-2.5">
          <StatusDot status={g.status ?? "unknown"} />
          <Link to={guestPath(g)} data-row-link className="truncate text-14 font-medium after:absolute after:inset-0">
            {name}
          </Link>
          {address && <span className="num shrink-0 text-fg-2">{address}</span>}
          {isProtected && <ShieldCheck size={14} className="shrink-0 text-accent" aria-label="protected" />}
          {g.lock && <Lock size={13} className="shrink-0 text-warn" aria-label={`locked: ${g.lock}`} />}
        </span>
      </td>
      <td className={cx(TD, "num whitespace-nowrap text-fg-2")}>
        {GUEST_KIND[g.type].short} {g.vmid}
      </td>
      {showNode && <td className={cx(TD, "truncate font-mono text-fg-2")}>{g.node}</td>}
      {running ? (
        <>
          <td className={TD}>
            <Usage value={g.cpu} label={`CPU of ${name}`} {...CPU_LEVELS} />
          </td>
          <td className={TD}>
            <Usage value={ratio(g.mem, g.maxmem)} label={`Memory of ${name}`} text={formatBytesPair(g.mem, g.maxmem)} textClass={room(showNode).memText} {...MEM_LEVELS} />
          </td>
        </>
      ) : (
        <td className={cx(TD, "text-fg-3")} colSpan={2}>
          {g.template ? "template" : (g.status ?? "unknown")}
        </td>
      )}
      <td className={cx(TD, "num hidden whitespace-nowrap text-fg-2 @5xl:table-cell")}>{g.maxdisk ? formatBytes(g.maxdisk) : DASH}</td>
      <td className={cx(TD, "num whitespace-nowrap text-fg-2", room(showNode).uptime)}>{running && g.uptime ? formatUptime(g.uptime) : DASH}</td>
      <td className={TD}>
        <TagList tags={parseTags(g.tags)} tagStyle={tagStyle} />
      </td>
      <td className={TD}>
        <span className="relative z-10 flex justify-end">
          {g.status === "stopped" && !g.template && !noStart ? (
            <StartButton g={g} name={name} size={18} className="size-9 dense:size-8" />
          ) : !g.template ? (
            <IconButton
              label={`Console of ${name}`}
              icon={<SquareTerminal size={18} />}
              className="size-9 dense:size-8"
              disabled={!running || noConsole}
              to={`/console/${g.type}/${g.vmid}${g.type === "qemu" ? "?mode=vnc" : ""}`}
            />
          ) : null}
          <IconButton label={`Actions for ${name}`} icon={<Ellipsis size={18} />} className="size-9 dense:size-8" onClick={() => onMore(g.id)} />
        </span>
      </td>
    </tr>
  );
}

const Row = memo(
  GuestTableRow,
  (a, b) =>
    a.isProtected === b.isProtected &&
    a.showNode === b.showNode &&
    a.noConsole === b.noConsole &&
    a.noStart === b.noStart &&
    a.onMore === b.onMore &&
    a.tagStyle === b.tagStyle &&
    a.selected === b.selected &&
    a.onSelect === b.onSelect &&
    a.address === b.address &&
    sameGuestRow(a.g, b.g, true),
);

export interface GuestTableProps {
  guests: GuestResource[];
  /** Rows to draw for now (`useRowFill`); the room of the others is kept. */
  limit: number;
  protectedIds: ReadonlySet<number>;
  showNode: boolean;
  noConsole: boolean;
  me: ReturnType<typeof useSession>;
  sort: GuestSort;
  dir: SortDir;
  onSort: (s: GuestSort) => void;
  onMore: (id: string) => void;
  tagStyle: TagStyle;
  /** Ids of the selected rows. */
  selected: ReadonlySet<string>;
  onSelect: (id: string, checked: boolean, shift: boolean) => void;
  /** Row id to the address the search found it by. */
  addresses?: ReadonlyMap<string, string>;
  /** The header checkbox: every selectable row shown, or none. */
  onSelectAll: (checked: boolean) => void;
}

/** The guest list at the `desk:` breakpoint: every guest on one line, sorted by its headers. */
export function GuestTable({ guests, limit, protectedIds, showNode, noConsole, me, sort, dir, onSort, onMore, tagStyle, selected, onSelect, onSelectAll, addresses }: GuestTableProps) {
  const head = { sort, dir, onSort };
  const order = guests.filter(selectable).map((g) => g.id);
  const all = headerState(order, selected);
  const dense = useDense();
  useRowKeys();
  return (
    <Card pad="none" className="@container mx-gutter mt-3">
      <table className="w-full table-fixed">
        <thead>
          <tr>
            <th scope="col" className={cx("h-10", SELECT_CELL)}>
              {order.length > 0 && <SelectBox label="Select all shown" checked={all === "all"} mixed={all === "some"} onChange={onSelectAll} />}
            </th>
            <SortHeader value="name" {...head} className="pl-1">Name</SortHeader>
            <SortHeader value="vmid" {...head} className="w-21">ID</SortHeader>
            {showNode && <th scope="col" className={cx(TH, "w-24")}>Node</th>}
            <SortHeader value="cpu" {...head} className="w-32 @5xl:w-34">CPU</SortHeader>
            <SortHeader value="mem" {...head} className={room(showNode).memCol}>Memory</SortHeader>
            <th scope="col" className={cx(TH, "hidden w-24 @5xl:table-cell")}>Disk size</th>
            <th scope="col" className={cx(TH, "w-20", room(showNode).uptime)}>Uptime</th>
            <th scope="col" className={cx(TH, "w-36")}>Tags</th>
            <th scope="col" className={cx(TH, "w-24")}><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {guests.slice(0, limit).map((g) => (
            <Row key={g.id} g={g} isProtected={protectedIds.has(g.vmid)} showNode={showNode} noConsole={noConsole} noStart={!!mutationBlock(me, g.vmid)} onMore={onMore} tagStyle={tagStyle} selected={selected.has(g.id)} onSelect={onSelect} address={addresses?.get(g.id)} />
          ))}
        </tbody>
      </table>
      {guests.length > limit && <div aria-hidden style={{ height: (guests.length - limit) * (dense ? DENSE_ROW_HEIGHT : ROW_HEIGHT) }} />}
    </Card>
  );
}
