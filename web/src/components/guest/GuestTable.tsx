import { ArrowDown, ArrowUp, Ellipsis, Lock, ShieldCheck, SquareTerminal } from "lucide-react";
import { memo } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatPercent, formatUptime, ratio } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath, isRunning, parseTags } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import type { TagStyle } from "../../lib/tag-colors.ts";
import { Card, IconButton, Meter, StatusDot, TagList } from "../ui/index.ts";

export type GuestSort = "name" | "vmid" | "cpu" | "mem";
export type SortDir = "asc" | "desc";
/** Names and ids read upwards; for load the busiest guests come first. */
export const DEFAULT_DIR: Record<GuestSort, SortDir> = { name: "asc", vmid: "asc", cpu: "desc", mem: "desc" };

const TH = "h-10 px-3 text-left text-xs font-medium text-fg-2 first:pl-gutter last:pr-2";
const TD = "px-3 py-1.5 first:pl-gutter last:pr-2";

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

// The table is `@container`: columns come and go with the room it has, so names stay readable.
// A cluster's extra Node column pays for itself by delaying the ones worth least.
const ROOM = {
  host: { memText: "@5xl:inline", memCol: "w-34 @5xl:w-64", uptime: "" },
  cluster: { memText: "@7xl:inline", memCol: "w-34 @5xl:w-36 @7xl:w-64", uptime: "hidden @5xl:table-cell" },
};
const room = (showNode: boolean) => ROOM[showNode ? "cluster" : "host"];

interface RowProps {
  g: GuestResource;
  isProtected: boolean;
  showNode: boolean;
  /** Consoles are refused (read-only server). */
  noConsole: boolean;
  onMore: (id: string) => void;
  tagStyle: TagStyle;
}

// The whole row is one real link (the name's `after:` layer covers it), so middle click and
// "open in new tab" work; the buttons sit above that layer.
const Row = memo(function Row({ g, isProtected, showNode, noConsole, onMore, tagStyle }: RowProps) {
  const running = isRunning(g);
  const name = guestName(g);
  return (
    <tr className="pressable relative border-t border-line text-13">
      <td className={TD}>
        <span className="flex min-w-0 items-center gap-2.5">
          <StatusDot status={g.status ?? "unknown"} />
          <Link to={guestPath(g)} className="truncate text-14 font-medium after:absolute after:inset-0">
            {name}
          </Link>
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
            <Usage value={g.cpu} label={`CPU of ${name}`} warnAt={0.8} critAt={0.95} />
          </td>
          <td className={TD}>
            <Usage value={ratio(g.mem, g.maxmem)} label={`Memory of ${name}`} text={formatBytesPair(g.mem, g.maxmem)} textClass={room(showNode).memText} warnAt={0.85} critAt={0.95} />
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
          {!g.template && (
            <IconButton
              label={`Console of ${name}`}
              icon={<SquareTerminal size={18} />}
              className="size-9"
              disabled={!running || noConsole}
              to={`/console/${g.type}/${g.vmid}${g.type === "qemu" ? "?mode=vnc" : ""}`}
            />
          )}
          <IconButton label={`Actions for ${name}`} icon={<Ellipsis size={18} />} className="size-9" onClick={() => onMore(g.id)} />
        </span>
      </td>
    </tr>
  );
});

export interface GuestTableProps {
  guests: GuestResource[];
  protectedIds: ReadonlySet<number>;
  showNode: boolean;
  noConsole: boolean;
  sort: GuestSort;
  dir: SortDir;
  onSort: (s: GuestSort) => void;
  onMore: (id: string) => void;
  tagStyle: TagStyle;
}

/** The guest list at the `desk:` breakpoint: every guest on one line, sorted by its headers. */
export function GuestTable({ guests, protectedIds, showNode, noConsole, sort, dir, onSort, onMore, tagStyle }: GuestTableProps) {
  const head = { sort, dir, onSort };
  return (
    <Card pad="none" className="@container mx-gutter mt-3">
      <table className="w-full table-fixed">
        <thead>
          <tr>
            <SortHeader value="name" {...head}>Name</SortHeader>
            <SortHeader value="vmid" {...head} className="w-22">ID</SortHeader>
            {showNode && <th scope="col" className={cx(TH, "w-24")}>Node</th>}
            <SortHeader value="cpu" {...head} className="w-34 @5xl:w-36">CPU</SortHeader>
            <SortHeader value="mem" {...head} className={room(showNode).memCol}>Memory</SortHeader>
            <th scope="col" className={cx(TH, "hidden w-24 @5xl:table-cell")}>Disk size</th>
            <th scope="col" className={cx(TH, "w-22", room(showNode).uptime)}>Uptime</th>
            <th scope="col" className={cx(TH, "w-36 @5xl:w-40")}>Tags</th>
            <th scope="col" className={cx(TH, "w-24")}><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {guests.map((g) => (
            <Row key={g.id} g={g} isProtected={protectedIds.has(g.vmid)} showNode={showNode} noConsole={noConsole} onMore={onMore} tagStyle={tagStyle} />
          ))}
        </tbody>
      </table>
    </Card>
  );
}
