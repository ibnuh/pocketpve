import { ArrowUpRight, ChevronDown, ChevronRight, FolderOpen, LoaderCircle, Lock, RotateCw, SearchX, ShieldCheck } from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { cx } from "../../lib/cx.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath } from "../../lib/guests.ts";
import { isOciTemplate } from "../../lib/oci.ts";
import { useResources } from "../../lib/queries.ts";
import { useDesk } from "../../lib/media.ts";
import {
  contentCounts,
  contentLabel,
  filterVolumes,
  groupVolumes,
  isProtected,
  parseVolid,
  selectGuestLabels,
  sortVolumes,
  toNum,
  useStorageContent,
} from "../../lib/storage-queries.ts";
import type { StorageVolume, VolumeGroup, VolumeSort } from "../../lib/storage-queries.ts";
import { useDebouncedUrlParam, useUrlParam } from "../node/url.ts";
import {
  Button,
  Card,
  Chip,
  EmptyState,
  ErrorState,
  Freshness,
  Gap,
  IconButton,
  Meta,
  SearchInput,
  Section,
  Select,
  SkeletonRows,
  StatusDot,
} from "../ui/index.ts";
import { ContentTable } from "./ContentTable.tsx";
import { VolumeSheet, type VolumeMode } from "./VolumeSheet.tsx";

const SORTS: { value: VolumeSort; label: string }[] = [
  { value: "name", label: "By name" },
  { value: "size", label: "By size" },
  { value: "date", label: "By date" },
];
/** Rows rendered at first and added each time the end of the list scrolls into view. */
const PAGE = 80;
/** Above this many rows the guest groups start collapsed. */
const COLLAPSE_ABOVE = 40;

const shortDate = (epochSeconds: number) =>
  new Date(epochSeconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short" });

interface VolumeRowProps {
  v: StorageVolume;
  onOpen: (volid: string) => void;
  indent: boolean;
  /** Name of the group's guest: a note that only repeats it is not shown. */
  guest: string | undefined;
}

const VolumeRow = memo(function VolumeRow({ v, onOpen, indent, guest }: VolumeRowProps) {
  const { name } = parseVolid(v.volid);
  const isBackup = v.content === "backup";
  const created = toNum(v.ctime);
  // A backup is identified by its time; everything else by its file name.
  const title = isBackup && created ? formatDateTime(created) : name;
  const sub = isBackup
    ? [v.format, v.notes && v.notes !== guest ? v.notes : undefined].filter(Boolean)
    : [isOciTemplate(v) ? "OCI image" : v.format, created ? formatDateTime(created) : undefined].filter(Boolean);
  return (
    <button
      type="button"
      onClick={() => onOpen(v.volid)}
      className={cx("row-cv pressable flex [--row-h:56.5px] min-h-13 w-full items-center gap-3 py-2 pr-gutter text-left", indent ? "pl-11" : "pl-gutter")}
    >
      <span className="min-w-0 flex-1">
        <span className={cx("block text-15 font-medium leading-snug", isBackup ? "num truncate" : "[overflow-wrap:anywhere]")}>{title}</span>
        {sub.length > 0 && <span className="num mt-0.5 block truncate text-13 leading-snug text-fg-2"><Meta items={sub} /></span>}
      </span>
      {isProtected(v) && <ShieldCheck size={15} className="shrink-0 text-accent" aria-label="protected" />}
      {v.verification?.state && v.verification.state !== "ok" && (
        <StatusDot tone="err" status={`verification ${v.verification.state}`} size={11} />
      )}
      <span className="num w-[72px] shrink-0 text-right text-13 text-fg-2">{formatBytes(toNum(v.size))}</span>
    </button>
  );
});

const GroupHeader = memo(function GroupHeader({
  g,
  open,
  onToggle,
}: {
  g: VolumeGroup;
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const title = g.vmid === undefined ? contentLabel(g.content, true) : g.guest ? guestName(g.guest) : `Guest ${g.vmid}`;
  const noun = g.items.every((v) => v.content === "backup") ? "backup" : "volume";
  const count = `${g.items.length} ${g.items.length === 1 ? noun : `${noun}s`}`;
  const locked = g.items.filter(isProtected).length;
  return (
    <div className="row-cv flex items-stretch [--row-h:56px] bg-surface-2/60">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(g.key)}
        className="pressable flex min-h-13 min-w-0 flex-1 items-center gap-2 py-2 pl-3 pr-2 text-left"
      >
        {open ? (
          <ChevronDown size={18} className="shrink-0 text-fg-3" aria-hidden />
        ) : (
          <ChevronRight size={18} className="shrink-0 text-fg-3" aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-15 font-semibold leading-snug">{title}</span>
            {locked > 0 && <Lock size={12} className="shrink-0 text-fg-3" aria-label={`${locked} protected`} />}
          </span>
          <span className="num mt-0.5 block truncate text-xs leading-snug text-fg-2">
            {g.vmid !== undefined && (
              <>
                {g.guest ? `${GUEST_KIND[g.guest.type].short} ${g.vmid}` : <span className="text-warn">no such guest</span>}
               <Gap />
              </>
            )}
            {count}
            {g.latest !== undefined && noun === "backup" && <><Gap />latest {shortDate(g.latest)}</>}
          </span>
        </span>
        <span className="num shrink-0 text-right text-13 font-medium">{formatBytes(g.size)}</span>
      </button>
      {g.guest ? (
        <Link
          to={guestPath(g.guest)}
          aria-label={`Open ${guestName(g.guest)}`}
          title={`Open ${guestName(g.guest)}`}
          className="pressable flex w-11 shrink-0 items-center justify-center text-fg-2"
        >
          <ArrowUpRight size={18} aria-hidden />
        </Link>
      ) : (
        <span className="w-3 shrink-0" />
      )}
    </div>
  );
});

type Entry = { kind: "group"; g: VolumeGroup; open: boolean } | { kind: "volume"; v: StorageVolume; guest: string | undefined };

export function ContentBrowser({ node, storage }: { node: string; storage: string }) {
  const content = useStorageContent(node, storage);
  // Guest names only: the shell's poll keeps them recent.
  const guests = useResources(selectGuestLabels, { interval: false }).data;
  const [c, setC] = useUrlParam<string>("c", "");
  const [q, setQ, flushQ] = useDebouncedUrlParam("q");
  const [sortParam, setSort] = useUrlParam<VolumeSort>("sort", "name", ["name", "size", "date"]);
  const dq = useDeferredValue(q);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const [limit, setLimit] = useState(PAGE);
  const [sheet, setSheet] = useState<{ volid: string; mode: VolumeMode } | undefined>();
  const openSheet = useCallback((volid: string, mode: VolumeMode = "sheet") => setSheet({ volid, mode }), []);
  // The table sorts by its headings, so the groups keep one order there.
  const desk = useDesk();
  const sort = desk ? "name" : sortParam;

  const all = content.data;
  const counts = useMemo(() => contentCounts(all ?? []), [all]);
  // A filter left over in the URL for a type this storage does not hold means "all".
  const active = counts.some((x) => x.type === c) ? c : "";

  const guestNames = useMemo(() => {
    const m = new Map<number, string>();
    for (const g of guests ?? []) m.set(g.vmid, guestName(g));
    return m;
  }, [guests]);

  // Only a search reads guest names: without one a rename need not filter and sort again.
  const searchNames = dq.trim() === "" ? undefined : guestNames;
  const shown = useMemo(
    () => sortVolumes(filterVolumes(all ?? [], { content: active, q: dq, guestName: (id) => searchNames?.get(id) }), sort),
    [all, active, dq, sort, searchNames],
  );
  const groups = useMemo(() => {
    const g = groupVolumes(shown, guests, sort === "size");
    if (sort === "date") g.sort((a, b) => (a.vmid === undefined ? 1 : 0) - (b.vmid === undefined ? 1 : 0) || (b.latest ?? 0) - (a.latest ?? 0));
    return g;
  }, [shown, guests, sort]);

  const searching = dq.trim() !== "";
  const collapsedByDefault = !searching && shown.length > COLLAPSE_ABOVE;
  const entries = useMemo(() => {
    const out: Entry[] = [];
    const single = groups.length === 1 && groups[0]?.vmid === undefined;
    for (const g of groups) {
      const open = single || collapsedByDefault === toggled.has(g.key);
      if (!single) out.push({ kind: "group", g, open });
      if (open) {
        const guest = g.guest ? guestName(g.guest) : undefined;
        for (const v of g.items) out.push({ kind: "volume", v, guest });
      }
    }
    return { list: out, grouped: !single };
  }, [groups, collapsedByDefault, toggled]);

  // Start again from the first page whenever the list is a different one.
  useEffect(() => setLimit(PAGE), [active, dq, sort, storage]);
  useEffect(() => setToggled(new Set()), [active, storage, collapsedByDefault]);

  const sentinel = useRef<HTMLDivElement>(null);
  const more = entries.list.length > limit;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !more) return;
    const io = new IntersectionObserver(
      (hits) => {
        if (hits.some((h) => h.isIntersecting)) setLimit((n) => n + PAGE);
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [more, limit]);

  const onToggle = useCallback((key: string) => {
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const sheetVolume = useMemo(() => all?.find((v) => v.volid === sheet?.volid), [all, sheet]);

  const totalSize = useMemo(() => shown.reduce((n, v) => n + (toNum(v.size) ?? 0), 0), [shown]);
  const only = active || (counts.length === 1 ? (counts[0]?.type ?? "") : "");
  const noun = only === "backup" ? "backup" : only === "iso" ? "ISO image" : only === "vztmpl" ? "template" : "volume";
  const filtered = active !== "" || q !== "";

  return (
    <Section
      title="Content"
      action={
        <span className="-my-2 flex items-center gap-1 text-xs">
          {content.isFetching && !all ? null : <Freshness updatedAt={content.dataUpdatedAt} stale={content.isError} />}
          <IconButton
            label="Refresh content"
            icon={
              content.isFetching ? <LoaderCircle size={18} className="animate-spin" aria-hidden /> : <RotateCw size={18} aria-hidden />
            }
            disabled={content.isFetching}
            onClick={() => void content.refetch()}
          />
        </span>
      }
    >
      {!all ? (
        content.isError ? (
          <ErrorState error={content.error} onRetry={() => void content.refetch()} retrying={content.isFetching} />
        ) : (
          <>
            <p role="status" className="mb-2 flex items-center gap-2 px-1 text-13 text-fg-2">
              <LoaderCircle size={15} className="animate-spin text-accent" aria-hidden />
              Listing volumes… large storages can take a while.
            </p>
            {desk ? (
              <ContentTable node={node} storage={storage} groups={undefined} grouped={false} guests={guests} onOpen={openSheet} />
            ) : (
              <Card pad="none">
                <SkeletonRows count={5} />
              </Card>
            )}
          </>
        )
      ) : all.length === 0 ? (
        <EmptyState icon={<FolderOpen size={22} aria-hidden />} title="Nothing stored here" />
      ) : (
        <>
          {counts.length > 1 && (
            <div className="no-scrollbar -mx-gutter -mt-0.5 mb-2 flex gap-2 overflow-x-auto px-gutter py-1">
              <Chip selected={active === ""} count={all.length} onClick={() => setC("")}>
                All
              </Chip>
              {counts.map((x) => (
                <Chip key={x.type} selected={active === x.type} count={x.count} onClick={() => setC(x.type)}>
                  {contentLabel(x.type, true)}
                </Chip>
              ))}
            </div>
          )}
          <div className="mb-2 flex items-center gap-2">
            <SearchInput value={q} onChange={setQ} onBlur={flushQ} placeholder="Name, guest, notes" label="Search volumes" className="min-w-0 flex-1" />
            {!desk && <Select compact label="Sort by" value={sort} onChange={setSort} options={SORTS} className="w-[112px] shrink-0" />}
          </div>
          <div className="num mb-2 flex justify-between gap-3 px-1 text-xs text-fg-2">
            <span>
              {shown.length} {shown.length === 1 ? noun : `${noun}s`}
              {filtered && shown.length !== all.length ? ` of ${all.length}` : ""}
              {entries.grouped && groups.length > 1 ? ` in ${groups.length} groups` : ""}
            </span>
            <span>{formatBytes(totalSize)}</span>
          </div>
          {shown.length === 0 ? (
            <EmptyState
              icon={<SearchX size={22} aria-hidden />}
              title="No volume matches"
              action={
                <Button
                  onClick={() => {
                    setQ("");
                    setC("", { drop: ["q"] });
                  }}
                >
                  Clear filters
                </Button>
              }
            />
          ) : desk ? (
            <ContentTable node={node} storage={storage} groups={groups} grouped={entries.grouped} guests={guests} onOpen={openSheet} className={content.isFetching ? "opacity-70" : undefined} />
          ) : (
            <Card pad="none" className={cx("-mx-gutter rounded-none border-x-0 sm:mx-0 sm:rounded-card sm:border-x", content.isFetching && "opacity-70")}>
              {entries.list.slice(0, limit).map((e) =>
                e.kind === "group" ? (
                  <GroupHeader key={e.g.key} g={e.g} open={e.open} onToggle={onToggle} />
                ) : (
                  <VolumeRow key={e.v.volid} v={e.v} onOpen={openSheet} indent={entries.grouped} guest={e.guest} />
                ),
              )}
              {more && (
                <div ref={sentinel} className="num px-gutter py-3 text-center text-xs text-fg-3">
                  Showing {limit} of {entries.list.length} rows…
                </div>
              )}
            </Card>
          )}
        </>
      )}
      <VolumeSheet volume={sheetVolume} mode={sheet?.mode} node={node} storage={storage} guests={guests} onClose={() => setSheet(undefined)} />
    </Section>
  );
}
