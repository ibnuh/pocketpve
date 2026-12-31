import { ArrowDown, ArrowUp, Check, Ellipsis, Lock, Minus, ShieldCheck, SquareTerminal } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { headerState, selectable } from "../../lib/bulk.ts";
import { hideCellText, showCellText } from "../../lib/cell-text.ts";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatPercent, formatUptime, ratio } from "../../lib/format.ts";
import { CPU_LEVELS, MEM_LEVELS, sameGuestRow } from "../../lib/guest-row.ts";
import type { GuestSort, SortDir } from "../../lib/guest-sort.ts";
import { GUEST_KIND, guestName, guestPath, ipTags, isRunning, parseTags } from "../../lib/guests.ts";
import { useDense } from "../../lib/media.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, type useSession } from "../../lib/queries.ts";
import { openRowMenu, useRowKeys } from "../../lib/row-keys.ts";
import { StartButton } from "./StartButton.tsx";
import type { TagStyle } from "../../lib/tag-colors.ts";
import { Card, IconButton, Meter, StatusDot, TagLine } from "../ui/index.ts";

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

/** `bytes` takes the percentage's place while the column is too narrow for `text`, which has both. */
function Usage({ value, label, meter, text, textClass, bytes, warnAt, critAt }: { value: number | undefined; label: string; meter: string; text?: string; textClass?: string; bytes?: { text: string; narrow: string; wide: string }; warnAt: number; critAt: number }) {
  return (
    <div className="flex items-center gap-2.5">
      <Meter value={value} label={label} warnAt={warnAt} critAt={critAt} className={cx("shrink-0", meter)} />
      {bytes && <span className={cx("num w-14 shrink-0 whitespace-nowrap text-right", bytes.narrow)}>{bytes.text}</span>}
      <span className={cx("num w-10 shrink-0 text-right", bytes?.wide)}>{formatPercent(value)}</span>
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
// A cluster's extra Node column and an IP address column pay for themselves by delaying the ones
// worth least. `ip` is only used where some guest has an address among its tags.
const CPU_COL = "w-32 @5xl:w-34";
const METER = "w-12 @5xl:w-16";
const ROOM = {
  host: { cpu: CPU_COL, meter: METER, mem: "w-32 @5xl:w-64", bytes: { narrow: "@5xl:hidden", wide: "hidden @5xl:inline" }, memWide: "w-36 @5xl:w-64", memText: "@5xl:inline", disk: "hidden @5xl:table-cell", uptime: "", ip: "", tags: "w-36 @[84rem]:w-60" },
  hostIp: { cpu: "w-27 @5xl:w-34", meter: "w-8 @5xl:w-16", mem: "w-27 @5xl:w-36 @6xl:w-64", bytes: { narrow: "@6xl:hidden", wide: "hidden @6xl:inline" }, memWide: "w-36 @6xl:w-64", memText: "@6xl:inline", disk: "hidden @7xl:table-cell", uptime: "hidden @5xl:table-cell", ip: "w-34 @5xl:w-37", tags: "w-28 @5xl:w-36 @7xl:w-48 @[84rem]:w-60" },
  cluster: { cpu: CPU_COL, meter: METER, mem: "w-32 @5xl:w-36 @7xl:w-64", bytes: { narrow: "@7xl:hidden", wide: "hidden @7xl:inline" }, memWide: "w-36 @7xl:w-64", memText: "@7xl:inline", disk: "hidden @5xl:table-cell", uptime: "hidden @5xl:table-cell", ip: "", tags: "w-36 @[92rem]:w-60" },
  clusterIp: {
    cpu: CPU_COL,
    meter: METER,
    mem: "w-32 @5xl:w-36 @7xl:w-64",
    bytes: { narrow: "@7xl:hidden", wide: "hidden @7xl:inline" }, memWide: "w-36 @7xl:w-64", memText: "@7xl:inline",
    disk: "hidden @[88rem]:table-cell",
    uptime: "hidden @6xl:table-cell",
    ip: "hidden w-37 @5xl:table-cell",
    tags: "w-36 @[96rem]:w-60",
  },
};
const room = (showNode: boolean, showIp: boolean) => ROOM[showNode ? (showIp ? "clusterIp" : "cluster") : showIp ? "hostIp" : "host"];

/** The width inside the Tags column. */
function useTagRoom() {
  const ref = useRef<HTMLTableCellElement>(null);
  // Until it is measured, before the first paint, its narrowest.
  const [width, setWidth] = useState(88);
  useLayoutEffect(() => {
    const th = ref.current;
    if (!th) return;
    const look = () => setWidth(Math.floor(th.offsetWidth - 24));
    look();
    const ro = new ResizeObserver(look);
    ro.observe(th);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

interface RowProps {
  g: GuestResource;
  isProtected: boolean;
  showNode: boolean;
  showIp: boolean;
  /** Pixels for the tags. */
  tagRoom: number;
  /** Consoles are refused (read-only server). */
  noConsole: boolean;
  /** Power actions are refused (read-only server, protected guest). */
  noStart: boolean;
  onMore: (id: string) => void;
  tagStyle: TagStyle;
  selected: boolean;
  onSelect: (id: string, checked: boolean, shift: boolean) => void;
  address?: string;
  /** Sorted by memory, which goes by the bytes in use. */
  byMemory: boolean;
}

// The whole row is one real link (the name's `after:` layer covers it), so middle click and
// "open in new tab" work; the buttons sit above that layer.
function GuestTableRow({ g, isProtected, showNode, showIp, tagRoom, noConsole, noStart, onMore, tagStyle, selected, onSelect, address, byMemory }: RowProps) {
  const running = isRunning(g);
  const name = guestName(g);
  const cols = room(showNode, showIp);
  const tags = useMemo(() => parseTags(g.tags), [g.tags]);
  const ips = useMemo(() => ipTags(g.tags), [g.tags]);
  // The one that was searched for, when it is one of them.
  const ip = address && ips.includes(address) ? address : ips[0];
  return (
    <tr
      className={cx("relative border-t border-line text-13 has-[[data-row-link]:focus-visible]:bg-surface-2", selected ? "bg-accent-soft" : "pressable")}
      onMouseMove={showCellText}
      onMouseLeave={hideCellText}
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
          {address && !(showIp && address === ip) && <span className="num shrink-0 text-fg-2">{address}</span>}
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
            <Usage value={g.cpu} label={`CPU of ${name}`} meter={cols.meter} {...CPU_LEVELS} />
          </td>
          <td className={TD}>
            <Usage value={ratio(g.mem, g.maxmem)} label={`Memory of ${name}`} meter={cols.meter} text={formatBytesPair(g.mem, g.maxmem)} textClass={cols.memText} bytes={byMemory ? { text: formatBytes(g.mem), ...cols.bytes } : undefined} {...MEM_LEVELS} />
          </td>
        </>
      ) : (
        <td className={cx(TD, "text-fg-3")} colSpan={2}>
          {g.template ? "template" : (g.status ?? "unknown")}
        </td>
      )}
      <td className={cx(TD, "num whitespace-nowrap text-fg-2", cols.disk)}>{g.maxdisk ? formatBytes(g.maxdisk) : DASH}</td>
      <td className={cx(TD, "num whitespace-nowrap text-fg-2", cols.uptime)}>{running && g.uptime ? formatUptime(g.uptime) : DASH}</td>
      {showIp && (
        <td className={cx(TD, "num text-fg-2", cols.ip)}>
          {ip ? (
            <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs" data-full={ips.length > 1 ? ips.join("\n") : undefined}>
              <span className="truncate">{ip}</span>
              {ips.length > 1 && <span className="shrink-0 text-fg-3">+{ips.length - 1}</span>}
            </span>
          ) : (
            DASH
          )}
        </td>
      )}
      <td className={TD}>
        <TagLine tags={tags} tagStyle={tagStyle} room={tagRoom} />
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
    a.showIp === b.showIp &&
    a.tagRoom === b.tagRoom &&
    a.noConsole === b.noConsole &&
    a.noStart === b.noStart &&
    a.onMore === b.onMore &&
    a.tagStyle === b.tagStyle &&
    a.selected === b.selected &&
    a.onSelect === b.onSelect &&
    a.address === b.address &&
    a.byMemory === b.byMemory &&
    sameGuestRow(a.g, b.g, true),
);

export interface GuestTableProps {
  guests: GuestResource[];
  /** Rows to draw for now (`useRowFill`); the room of the others is kept. */
  limit: number;
  protectedIds: ReadonlySet<number>;
  showNode: boolean;
  /** Some guest of the host has an address among its tags. */
  showIp: boolean;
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
export function GuestTable({ guests, limit, protectedIds, showNode, showIp, noConsole, me, sort, dir, onSort, onMore, tagStyle, selected, onSelect, onSelectAll, addresses }: GuestTableProps) {
  const head = { sort, dir, onSort };
  const order = guests.filter(selectable).map((g) => g.id);
  const all = headerState(order, selected);
  const dense = useDense();
  const cols = room(showNode, showIp);
  const [tagsHead, tagRoom] = useTagRoom();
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
            <SortHeader value="cpu" {...head} className={cols.cpu}>CPU</SortHeader>
            <SortHeader value="mem" {...head} className={sort === "mem" ? cols.memWide : cols.mem}>Memory</SortHeader>
            <th scope="col" className={cx(TH, "w-24", cols.disk)}>Disk size</th>
            <th scope="col" className={cx(TH, "w-20", cols.uptime)}>Uptime</th>
            {showIp && <th scope="col" className={cx(TH, cols.ip)}>IP address</th>}
            <th ref={tagsHead} scope="col" className={cx(TH, cols.tags)}>Tags</th>
            <th scope="col" className={cx(TH, "w-24")}><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {guests.slice(0, limit).map((g) => (
            <Row key={g.id} g={g} isProtected={protectedIds.has(g.vmid)} showNode={showNode} showIp={showIp} tagRoom={tagRoom} noConsole={noConsole} noStart={!!mutationBlock(me, g.vmid)} onMore={onMore} tagStyle={tagStyle} selected={selected.has(g.id)} onSelect={onSelect} address={addresses?.get(g.id)} byMemory={sort === "mem"} />
          ))}
        </tbody>
      </table>
      {guests.length > limit && <div aria-hidden style={{ height: (guests.length - limit) * (dense ? DENSE_ROW_HEIGHT : ROW_HEIGHT) }} />}
    </Card>
  );
}
