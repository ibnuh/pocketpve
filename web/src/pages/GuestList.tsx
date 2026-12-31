import { Check, CheckSquare, Ellipsis, Lock, Plus, SearchX, ShieldCheck, SquareTerminal } from "lucide-react";
import { Suspense, lazy, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { GuestActionSheet } from "../components/GuestActionSheet.tsx";
import { NewGuestSheet } from "../components/guest/NewGuestSheet.tsx";
import { StartButton } from "../components/guest/StartButton.tsx";
import { latestParams, useDebouncedUrlParam } from "../components/node/url.ts";
import { headerState, selectable, toggleSelection, visibleSelection } from "../lib/bulk.ts";
import { cx } from "../lib/cx.ts";
import { DASH, formatBytes, formatPercent, formatUptime, ratio } from "../lib/format.ts";
import { keepGuestCounts, readGuestCounts } from "../lib/guest-counts.ts";
import { matchesFilter, searchGuest, searchWords, withoutFilters, type GuestFilter } from "../lib/guest-search.ts";
import { openOnHost, unsearchedNote, useGuestFind, type FoundGuest } from "../lib/guest-find.ts";
import { GUEST_KIND, guestName, guestPath, ipTags, isIpTag, isRunning, parseTags } from "../lib/guests.ts";
import { CPU_LEVELS, MEM_LEVELS, sameGuestRow } from "../lib/guest-row.ts";
import { DEFAULT_DIR, sortGuests, type GuestSort, type SortDir } from "../lib/guest-sort.ts";
import { useLongPress } from "../lib/hooks.ts";
import { currentHost, getHostId, useHostId } from "../lib/host.ts";
import { matchingAddress } from "../lib/quick-search.ts";
import { useRowFill } from "../lib/row-fill.ts";
import type { GuestResource } from "../lib/pve-types.ts";
import { mutationBlock, useGuests, useSession } from "../lib/queries.ts";
import { useIsCluster } from "../lib/cluster-queries.ts";
import {
  Button,
  Card,
  Chip,
  DataTable,
  EmptyState,
  ErrorState,
  Freshness,
  Gap,
  IconButton,
  ListRow,
  Meter,
  Page,
  SearchInput,
  Section,
  Select,
  SkeletonRows,
  StatusDot,
  TagList,
} from "../components/ui/index.ts";
import { GuestTable } from "../components/guest/GuestTable.tsx";
import { useDesk } from "../lib/media.ts";
import type { PageReads } from "../lib/ahead.ts";
import { tagStyleQuery, useTagStyle, type TagStyle } from "../lib/tag-colors.ts";

// Lazy-loaded once something is selected.
const BulkActions = lazy(() => import("../components/guest/BulkActions.tsx"));
const NONE: ReadonlySet<string> = new Set();
const LIST_CARD = "rounded-none border-x-0 border-t-0 sm:mx-gutter sm:mt-3 sm:rounded-card sm:border-x sm:border-t";

/** A row with its divider, at the default text size. */
const ROW_HEIGHT = 65;

const FILTERS: { value: GuestFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "stopped", label: "Stopped" },
  { value: "qemu", label: "VMs" },
  { value: "lxc", label: "CTs" },
];
const SORTS: { value: GuestSort; label: string }[] = [
  { value: "name", label: "Name" },
  { value: "vmid", label: "ID" },
  { value: "cpu", label: "CPU" },
  { value: "mem", label: "Memory" },
];
const isFilter = (v: string | null): v is GuestFilter => FILTERS.some((f) => f.value === v);
const isSort = (v: string | null): v is GuestSort => SORTS.some((s) => s.value === v);

/** `text` is shown in place of the percentage; `wide` makes room for it. */
function MiniMetric({ label, value, text, wide, warnAt, critAt }: { label: string; value: number | undefined; text?: string; wide?: boolean; warnAt: number; critAt: number }) {
  return (
    <div className={wide ? "w-[76px]" : "w-[58px] sm:w-[68px]"}>
      <div className="flex items-baseline justify-between gap-1 leading-none">
        <span className="text-10 font-medium text-fg-3">{label}</span>
        <span className="num text-11 font-medium text-fg">{text ?? formatPercent(value)}</span>
      </div>
      <Meter value={value} label={label} warnAt={warnAt} critAt={critAt} className="mt-1 w-full" />
    </div>
  );
}

interface RowProps {
  g: GuestResource;
  isProtected: boolean;
  noConsole: boolean;
  /** Power actions are refused (read-only server, protected guest). */
  noStart: boolean;
  onMore: (id: string) => void;
  /** Show the node name (clusters). */
  showNode?: boolean;
  tagStyle: TagStyle;
  /** Mobile/tablet multi-select mode. */
  selecting: boolean;
  selected: boolean;
  onSelect: (id: string, checked: boolean, shift: boolean) => void;
  /** The address the search found it by. */
  address?: string;
  /** Sorted by memory: the bytes it uses, which is what the order goes by. */
  byMemory: boolean;
}

const GuestRow = memo(
  function GuestRow({ g, isProtected, noConsole, noStart, onMore, showNode, tagStyle, selecting, selected, onSelect, address, byMemory }: RowProps) {
    const running = isRunning(g);
    const name = guestName(g);
    const canPick = selectable(g);
    const press = useLongPress(() => {
      if (!selecting) onMore(g.id);
    });
    const showConsole = running && !g.template && !noConsole;
    const showStart = g.status === "stopped" && !g.template && !noStart;
    // Kept while only the numbers move: these are most of what a row costs to draw.
    const tags = useMemo(() => <TagList tags={parseTags(g.tags)} tagStyle={tagStyle} inline />, [g.tags, tagStyle]);
    const actions = useMemo(
      () =>
        selecting ? undefined : (
          <div className="flex items-center">
            {showStart && <StartButton g={g} name={name} />}
            {showConsole && (
              <IconButton
                label={`Console of ${name}`}
                icon={<SquareTerminal size={19} />}
                to={`/console/${g.type}/${g.vmid}${g.type === "qemu" ? "?mode=vnc" : ""}`}
              />
            )}
            <IconButton label={`Actions for ${name}`} icon={<Ellipsis size={20} />} onClick={() => onMore(g.id)} />
          </div>
        ),
      [selecting, showStart, showConsole, name, g.id, g.type, g.vmid, g.node, onMore],
    );
    return (
      <ListRow
        className={cx("row-cv [--row-h:64px]", selecting && selected && "bg-accent-soft")}
        to={selecting ? undefined : guestPath(g)}
        onClick={selecting && canPick ? () => onSelect(g.id, !selected, false) : undefined}
        disabled={selecting && !canPick}
        pressProps={selecting ? (canPick ? { "aria-pressed": selected } : undefined) : press}
        leading={
          selecting ? (
            <span className="flex items-center gap-2.5">
              {canPick ? (
                <span
                  aria-hidden
                  className={cx(
                    "flex size-[18px] shrink-0 items-center justify-center rounded-[5px] border transition-colors",
                    selected ? "border-accent bg-accent text-accent-fg" : "border-line-strong bg-surface-2",
                  )}
                >
                  {selected && <Check size={13} strokeWidth={3} />}
                </span>
              ) : (
                <span className="size-[18px] shrink-0" aria-hidden />
              )}
              <StatusDot status={g.status ?? "unknown"} />
            </span>
          ) : (
            <StatusDot status={g.status ?? "unknown"} />
          )
        }
        title={
          <span className="flex items-center gap-1.5">
            <span className="truncate">{name}</span>
            {isProtected && <ShieldCheck size={14} className="shrink-0 text-accent" aria-label="protected" />}
            {g.lock && <Lock size={13} className="shrink-0 text-warn" aria-label={`locked: ${g.lock}`} />}
          </span>
        }
        subtitle={
          // One line where they fit: tags follow the id and wrap rather than being cut off.
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-[18px]">
            <span className="num text-fg-2">
              {GUEST_KIND[g.type].short} {g.vmid}
              {showNode && <span className="font-mono text-fg-3"><Gap />{g.node}</span>}
              {running && g.uptime ? <span className="text-fg-3"><Gap />{formatUptime(g.uptime, true)}</span> : null}
              {address && <><Gap />{address}</>}
            </span>
            {tags}
          </span>
        }
        trailing={
          running ? (
            <div className="space-y-1.5">
              <MiniMetric label="CPU" value={g.cpu} wide={byMemory} {...CPU_LEVELS} />
              <MiniMetric label="MEM" value={ratio(g.mem, g.maxmem)} text={byMemory ? formatBytes(g.mem) : undefined} wide={byMemory} {...MEM_LEVELS} />
            </div>
          ) : (
            <span className="text-xs text-fg-3">{g.template ? "template" : (g.status ?? "unknown")}</span>
          )
        }
        action={actions}
      />
    );
  },
  (a, b) =>
    a.isProtected === b.isProtected &&
    a.noConsole === b.noConsole &&
    a.noStart === b.noStart &&
    a.onMore === b.onMore &&
    a.showNode === b.showNode &&
    a.tagStyle === b.tagStyle &&
    a.selecting === b.selecting &&
    a.selected === b.selected &&
    a.onSelect === b.onSelect &&
    a.address === b.address &&
    a.byMemory === b.byMemory &&
    (!a.byMemory || formatBytes(a.g.mem) === formatBytes(b.g.mem)) &&
    sameGuestRow(a.g, b.g),
);

interface OtherGuest {
  g: FoundGuest;
  hostName: string;
  address: string | undefined;
}

/** The search's matches on the other hosts, in the columns of the table above. */
function OtherHostsTable({ rows, onOpen }: { rows: OtherGuest[]; onOpen: (g: FoundGuest) => void }) {
  // Only a search that found an address fills the column.
  const addressed = rows.some((r) => r.address);
  return (
    <DataTable
      label="Guests on other hosts"
      rows={rows}
      rowKey={({ g }) => `${g.host}/${g.type}/${g.vmid}`}
      onOpen={({ g }) => onOpen(g)}
      columns={[
        {
          key: "name",
          label: "Name",
          sort: ({ g }) => guestName(g),
          render: ({ g }) => (
            <span className="flex items-center gap-2.5">
              <StatusDot status={g.status} />
              <span className="truncate">{guestName(g)}</span>
            </span>
          ),
        },
        { key: "host", label: "Host", className: "w-48", sort: (r) => r.hostName, render: (r) => r.hostName },
        { key: "vmid", label: "ID", className: "w-28", sort: ({ g }) => g.vmid, render: ({ g }) => <span className="num">{GUEST_KIND[g.type].short} {g.vmid}</span> },
        { key: "state", label: "State", className: "w-28", sort: ({ g }) => g.status, render: ({ g }) => (g.template ? "template" : g.status) },
        ...(addressed ? [{ key: "address", label: "Address", className: "w-48", render: (r: OtherGuest) => <span className="num">{r.address ?? DASH}</span> }] : []),
      ]}
    />
  );
}

/** The list itself is polled all the time. */
export const reads: PageReads = () => [tagStyleQuery];

export default function GuestList() {
  const guests = useGuests();
  const cluster = useIsCluster();
  const desk = useDesk();
  const me = useSession();
  const tagStyle = useTagStyle();
  const [params, setParams] = useSearchParams();
  const [sheetId, setSheetId] = useState<string | undefined>();
  const [creating, setCreating] = useState(false);

  // Typed text is local; `?q=` follows after a pause or on blur (one router update, not one per key).
  const [q, setQ, flushQ] = useDebouncedUrlParam("q");
  const fParam = params.get("f");
  const f: GuestFilter = isFilter(fParam) ? fParam : "all";
  const sParam = params.get("sort");
  const sort: GuestSort = isSort(sParam) ? sParam : "name";
  const dirParam = params.get("dir");
  const dir: SortDir = dirParam === "asc" || dirParam === "desc" ? dirParam : DEFAULT_DIR[sort];
  const tag = params.get("tag") ?? "";
  const dq = useDeferredValue(q);

  // Filter state lives in the URL (shareable, survives back) without adding history
  // entries or resetting scroll.
  const setParam = useCallback(
    (key: string, value: string, fallback: string) => {
      setParams(
        () => {
          const next = latestParams();
          if (!value || value === fallback) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true, preventScrollReset: true },
      );
    },
    [setParams],
  );

  // A new column starts in its own direction; the current one flips.
  const setSort = useCallback(
    (next: GuestSort, flip: boolean) => {
      setParams(
        () => {
          const p = latestParams();
          const to: SortDir = flip && next === sort ? (dir === "asc" ? "desc" : "asc") : DEFAULT_DIR[next];
          if (next === "name") p.delete("sort");
          else p.set("sort", next);
          if (to === DEFAULT_DIR[next]) p.delete("dir");
          else p.set("dir", to);
          return p;
        },
        { replace: true, preventScrollReset: true },
      );
    },
    [setParams, sort, dir],
  );

  const all = guests.data;
  const protectedSet = useMemo(() => new Set(me?.protectedVmids ?? []), [me?.protectedVmids]);

  const tagOptions = useMemo(() => {
    const set = new Set<string>();
    for (const g of all ?? []) for (const t of parseTags(g.tags)) if (!isIpTag(t)) set.add(t);
    if (tag) set.add(tag);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [all, tag]);

  const showIp = useMemo(() => !!all?.some((g) => ipTags(g.tags).length), [all]);

  const counts = useMemo(() => {
    const c: Record<GuestFilter, number> = { all: 0, running: 0, stopped: 0, qemu: 0, lxc: 0 };
    for (const g of all ?? []) for (const x of FILTERS) if (matchesFilter(g, x.value)) c[x.value]++;
    return c;
  }, [all]);
  const [seenCounts] = useState(() => readGuestCounts(getHostId()));
  useEffect(() => {
    if (all) keepGuestCounts(getHostId(), counts);
  }, [all, counts]);

  const found = useGuestFind(dq);
  const hostId = useHostId();
  const host = me ? currentHost(me, hostId)?.id : undefined;
  const { shown, addresses } = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const words = searchWords(dq);
    const known = new Map(found.guests.filter((g) => g.host === host).map((g) => [`${g.type}/${g.vmid}`, g.addresses]));
    const addresses = new Map<string, string>();
    const named: GuestResource[] = [];
    // Below the others, so that addresses arriving later move nothing.
    const byAddress: GuestResource[] = [];
    for (const g of all ?? []) {
      if (!matchesFilter(g, f)) continue;
      const tags = parseTags(g.tags);
      if (tag && !tags.includes(tag)) continue;
      const addressList = known.get(`${g.type}/${g.vmid}`);
      const address = matchingAddress(addressList, needle);
      if (address) addresses.set(g.id, address);
      const hit = searchGuest(g, words, addressList, cluster ? g.node : undefined);
      if (hit === "named") named.push(g);
      else if (hit) byAddress.push(g);
    }
    return { shown: [...sortGuests(named, sort, dir), ...sortGuests(byAddress, sort, dir)], addresses };
  }, [all, dq, f, tag, sort, dir, cluster, found.guests, host]);

  const limit = useRowFill(shown.length);

  const hosts = me?.hosts;
  const others = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    if (!needle || host === undefined) return [];
    const names = new Map((hosts ?? []).map((h) => [h.id, h.name]));
    return found.guests
      .flatMap((g) => {
        const hostName = names.get(g.host);
        if (g.host === host || hostName === undefined || !matchesFilter(g, f)) return [];
        const tags = parseTags(g.tags);
        if (tag && !tags.includes(tag)) return [];
        const address = matchingAddress(g.addresses, needle);
        return searchGuest(g, searchWords(dq), g.addresses) ? [{ g, hostName, address }] : [];
      })
      .sort((a, b) => guestName(a.g).localeCompare(guestName(b.g), undefined, { numeric: true }));
  }, [found.guests, host, hosts, dq, f, tag]);
  const navigate = useNavigate();
  const openOther = (g: FoundGuest) => openOnHost({ host: g.host, path: guestPath(g) }, host!, navigate);

  // Multi-select (desktop table and mobile/tablet select mode). Whatever leaves the screen
  // (filter, search, a guest that vanishes, exiting select mode) leaves the selection too.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(NONE);
  const canSelect = desk || selecting;
  const order = useMemo(() => (canSelect ? shown.filter(selectable).map((g) => g.id) : []), [canSelect, shown]);
  const selected = visibleSelection(picked, order);
  if (selected !== picked) setPicked(selected);
  const orderRef = useRef(order);
  orderRef.current = order;
  const anchor = useRef<string | undefined>(undefined);
  const onSelect = useCallback((id: string, checked: boolean, shift: boolean) => {
    const from = anchor.current;
    anchor.current = id;
    setPicked((cur) => toggleSelection(cur, orderRef.current, id, checked, from, shift));
  }, []);
  const onSelectAll = useCallback((checked: boolean) => setPicked(new Set(checked ? orderRef.current : [])), []);
  const clearSelection = useCallback(() => setPicked(NONE), []);
  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setPicked(NONE);
  }, []);
  const keepSelected = useCallback(
    (ids: string[]) => {
      setPicked(new Set(ids));
      if (!desk && ids.length === 0) setSelecting(false);
    },
    [desk],
  );
  const selectedGuests = useMemo(() => shown.filter((g) => selected.has(g.id)), [shown, selected]);
  const visibleIds = useMemo(() => new Set(order), [order]);
  const allState = useMemo(() => headerState(order, selected), [order, selected]);
  const hasSelectable = useMemo(() => (all ?? []).some(selectable), [all]);
  const noConsole = !!mutationBlock(me, undefined, "console");
  // Stays mounted after the first selection, so an open dialog survives the list changing.
  const [bulk, setBulk] = useState(false);
  if (!bulk && selected.size > 0) setBulk(true);

  const sheetGuest = useMemo(() => all?.find((g) => g.id === sheetId), [all, sheetId]);
  const filtered = q !== "" || f !== "all" || tag !== "";

  const clear = () => {
    setQ("");
    setParams(() => withoutFilters(latestParams()), { replace: true, preventScrollReset: true });
  };

  return (
    <Page
      title="Guests"
      subtitle={
        !all && desk ? (
          // The line the count will take: the title moves up when it appears.
          <span aria-hidden>&nbsp;</span>
        ) : all ? (
          <span className="num">
            {filtered ? `${shown.length} of ${all.length}` : `${all.length} ${all.length === 1 ? "guest" : "guests"}`}
            {guests.isError && (
              <>
               <Gap />
                <Freshness updatedAt={guests.dataUpdatedAt} stale />
              </>
            )}
          </span>
        ) : undefined
      }
      flush
      desk
      actions={
        desk ? (
          <Button size="sm" variant="primary" icon={<Plus size={16} aria-hidden />} onClick={() => setCreating(true)}>
            New guest
          </Button>
        ) : selecting ? (
          <Button size="sm" variant="secondary" className="mr-1" onClick={exitSelecting}>
            Done
          </Button>
        ) : (
          <>
            {/* In place before the list is: it would push the search button aside. */}
            {(!all || hasSelectable) && (
              <IconButton label="Select guests" icon={<CheckSquare size={20} />} disabled={!all} onClick={() => setSelecting(true)} />
            )}
            <IconButton label="New guest" icon={<Plus size={22} />} onClick={() => setCreating(true)} />
          </>
        )
      }
      toolbar={
        <div className="space-y-2 pb-2 desk:flex desk:items-center desk:space-y-0 desk:pb-3">
          <div className="flex items-center gap-2 px-gutter desk:w-80 desk:shrink-0 desk:pr-0">
            <SearchInput
              value={q}
              onChange={setQ}
              onBlur={flushQ}
              placeholder="Name, ID, tag, IP"
              label="Search guests"
              className="min-w-0 flex-1"
            />
            {/* The desktop table sorts by its headers. */}
            <Select
              compact
              label="Sort by"
              value={sort}
              onChange={(v) => setSort(v, false)}
              options={SORTS.map((s) => ({ value: s.value, label: `By ${s.value === "name" || s.value === "mem" ? s.label.toLowerCase() : s.label}` }))}
              className="w-[116px] shrink-0 desk:hidden"
            />
          </div>
          <div className="no-scrollbar -my-0.5 flex items-center gap-2 overflow-x-auto px-gutter py-1">
            {!desk && selecting && order.length > 0 && (
              <>
                <Chip
                  selected={allState === "all"}
                  count={selected.size > 0 ? selected.size : undefined}
                  onClick={() => onSelectAll(allState !== "all")}
                >
                  {allState === "all" ? "Deselect all" : "Select all"}
                </Chip>
                <span className="h-5 w-px shrink-0 bg-line-strong" aria-hidden />
              </>
            )}
            {FILTERS.map((x) => (
              <Chip key={x.value} selected={f === x.value} count={all ? counts[x.value] : undefined} onClick={() => setParam("f", x.value, "all")}>
                {x.label}
                {!all && (
                  <span className="num invisible" aria-hidden>
                    {seenCounts[x.value]}
                  </span>
                )}
              </Chip>
            ))}
            {tagOptions.length > 0 && <span className="h-5 w-px shrink-0 bg-line-strong" aria-hidden />}
            {tagOptions.length > 0 && (
              <Select
                compact
                label="Filter by tag"
                value={tag}
                onChange={(v) => setParam("tag", v, "")}
                options={[{ value: "", label: "Any tag" }, ...tagOptions.map((t) => ({ value: t, label: `Tag: ${t}` }))]}
                className="w-[132px] shrink-0"
              />
            )}
          </div>
        </div>
      }
    >
      {!all ? (
        guests.isError ? (
          <ErrorState error={guests.error} onRetry={() => void guests.refetch()} retrying={guests.isFetching} />
        ) : (
          // The same box as the list, with rows as high as a guest's.
          <Card pad="none" className={cx(desk ? "mx-gutter mt-3" : LIST_CARD, "[&>*>*]:min-h-16")}>
            <SkeletonRows count={8} />
          </Card>
        )
      ) : shown.length === 0 && others.length ? null /* The matches below come first; the header has "0 of n". */
      : shown.length === 0 ? (
        <EmptyState
          icon={<SearchX size={22} aria-hidden />}
          title={found.pending ? "Searching..." : all.length === 0 ? "No guests on this host" : "No guest matches"}
          description={found.pending || all.length === 0 ? undefined : (unsearchedNote(found.unsearched) ?? "Try another search or clear the filters.")}
          action={
            filtered ? (
              <Button onClick={clear}>Clear filters</Button>
            ) : all.length === 0 ? (
              <Button variant="primary" onClick={() => setCreating(true)}>
                New guest
              </Button>
            ) : undefined
          }
        />
      ) : desk ? (
        <GuestTable
          guests={shown}
          limit={limit}
          protectedIds={protectedSet}
          showNode={cluster}
          showIp={showIp}
          noConsole={noConsole}
          me={me}
          addresses={addresses}
          sort={sort}
          dir={dir}
          onSort={(s) => setSort(s, true)}
          onMore={setSheetId}
          tagStyle={tagStyle}
          selected={selected}
          onSelect={onSelect}
          onSelectAll={onSelectAll}
        />
      ) : (
        <Card pad="none" className={LIST_CARD}>
          {shown.slice(0, limit).map((g) => (
            <GuestRow
              key={g.id}
              g={g}
              isProtected={protectedSet.has(g.vmid)}
              noConsole={noConsole}
              noStart={!!mutationBlock(me, g.vmid)}
              onMore={setSheetId}
              showNode={cluster}
              tagStyle={tagStyle}
              selecting={selecting}
              selected={selected.has(g.id)}
              onSelect={onSelect}
              address={addresses.get(g.id)}
              byMemory={sort === "mem"}
            />
          ))}
          {shown.length > limit && <div aria-hidden style={{ height: (shown.length - limit) * ROW_HEIGHT }} />}
        </Card>
      )}
      {others.length > 0 && (
        <Section title="On other hosts" className="mx-gutter mt-4">
          {desk ? (
            <OtherHostsTable rows={others} onOpen={openOther} />
          ) : (
          <Card pad="none">
            {others.map(({ g, hostName, address }) => (
              <ListRow
                key={`${g.host}/${g.type}/${g.vmid}`}
                onClick={() => openOther(g)}
                leading={<StatusDot status={g.status} />}
                title={guestName(g)}
                subtitle={
                  <span className="num text-xs text-fg-2">
                    {hostName}
                    <Gap />
                    {GUEST_KIND[g.type].short} {g.vmid}
                    {address && (
                      <>
                        <Gap />
                        {address}
                      </>
                    )}
                  </span>
                }
                trailing={g.status === "running" ? undefined : <span className="text-xs text-fg-3">{g.template ? "template" : g.status}</span>}
              />
            ))}
          </Card>
          )}
        </Section>
      )}
      {bulk && (
        <Suspense fallback={null}>
          <BulkActions
            guests={all ?? []}
            selected={selectedGuests}
            visible={visibleIds}
            me={me}
            showNode={cluster}
            onClear={clearSelection}
            onDone={keepSelected}
          />
        </Suspense>
      )}
      <GuestActionSheet guest={sheetGuest} onClose={() => setSheetId(undefined)} />
      <NewGuestSheet open={creating} onClose={() => setCreating(false)} />
    </Page>
  );
}
