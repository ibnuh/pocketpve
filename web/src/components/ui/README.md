# PocketPVE UI kit

Import everything from `../components/ui/index.ts`. Build screens from these parts and the
tokens in `web/src/styles.css`; do not add raw colours, new radii or one-off components.

## Tokens (Tailwind utilities generated from `styles.css`)

Colour values live in `web/src/lib/palettes.ts` (one entry per colour theme, dark and/or
light, plus the accent swatches); `web/src/palettes.css` is generated from it with
`node web/scripts/gen-palettes.ts`, and `palettes.test.ts` checks WCAG contrast of every
palette and fails when the CSS is stale. Never hardcode a colour that a palette changes.

| Kind | Utilities |
|---|---|
| Surfaces | `bg-bg` (page), `bg-surface` (cards, sheets), `bg-surface-2` (controls, insets), `bg-surface-3` (chips, skeletons), `bg-track` (meter track) |
| Lines | `border-line`, `border-line-strong`, `divide-line` |
| Text | `text-fg` (primary), `text-fg-2` (secondary), `text-fg-3` (faint: hints, units only) |
| Accent | `text-accent`, `bg-accent` + `text-accent-fg`, `bg-accent-soft` |
| Status | `ok` running/success, `warn` warning, `err` error (`bg-err-solid` + white for danger buttons), `paused`, `off` stopped; each has `text-*`, `bg-*`, `bg-*-soft` |
| Radii | `rounded-chip` 6, `rounded-control` 10, `rounded-card` 14, `rounded-sheet` 20 (8, 10, 14 at `dense:`) |
| Tap area | `tap-area` on a control smaller than 44 px (chips, pills, inline links): 44 px to touch, nothing moves. A scrolling row clips it, so give the row `-my-1 py-1` |
| Spacing | `px-gutter` 16 (page side padding), `h-touch`/`size-touch` 44 (min touch target, 36 at `dense:`), `h-field` 48 (36 at `dense:`), `h-header` 52 (64 at `desk:`, 56 at `dense:`), `h-nav` 56, `pt-sat`/`pb-sab` safe areas |
| Widths | `max-w-page` 720 (default column), `max-w-wide` 1120 (dashboards), `max-w-desk` 1600 (`desk:` only) |
| Breakpoints | `wide:` >= 900 px (nav becomes a left rail, Home goes two columns); `desk:` >= 1200 px (see Desktop below). Both are in px and Tailwind's `sm:`/`md:` in rem, which it sorts apart: `sm:` beats `wide:`/`desk:` on the same property, so write `sm:max-desk:` |
| Headings | sentence case, never upper case: `Section` title `text-14 font-semibold text-fg`; day and group heads inside a list `text-13 font-semibold text-fg-2`; labels in menus `text-xs font-medium text-fg-3` |
| Type | body `text-15` rows, `text-13` secondary, `text-2xs` 11 px labels. Use the named sizes (`text-10`..`text-26`, `text-xs`..`text-2xl`), never `text-[Npx]`: they follow the user's text size (`--text-scale`); **every number gets `num`** (tabular figures); ids/IPs/versions use `font-mono` |
| Motion | `animate-sheet-in`, `animate-pop-in`, `animate-fade-in`, `animate-shimmer`, `pressable` (press feedback). Reduced motion is handled globally. |
| Press | the browser's tap highlight is off. `pressable` for rows and tiles; anything else without an `active:` class of its own dims while pressed (`styles.css`) |
| Chart | `--chart-1..4` CSS variables (blue, orange, aqua, yellow), assigned in fixed order; never use status colours for a series |

Status is never colour alone: pair a colour with a shape (`StatusDot`), an icon or a word.
Usage thresholds are shared: `usageLevel(v)` gives `normal` < 75 % <= `warn` < 90 % <= `crit`.

## Components (one line each)

| Component | Usage |
|---|---|
| `Page` | `<Page title="Guests" subtitle="18 guests" back="/guests" actions={<IconButton .../>} toolbar={<Tabs .../>}>…</Page>`; props `leadingActions` (header buttons that come and go, left of search), `subtitle=""` (keeps the line while it loads), `wide`, `desk` (full desktop width; leave it off for forms), `inSidebar` (no back button at `desk:`), `parent={{ label: "Guests", to: "/guests" }}` (at `desk:` a breadcrumb in place of the back button), `flush` (edge-to-edge list), `fill` (full-height, console) |
| `Section` | `<Section title="Storage" to="/storage" toLabel="All storage">…</Section>` or `action={<Segmented .../>}` |
| `Card` | `<Card>…</Card>`; for lists `<Card pad="none">` (adds dividers between children) |
| `ListRow` | `<ListRow leading={<StatusDot status={g.status}/>} title={name} subtitle="CT 104" trailing={<span className="num">3%</span>} chevron to="/guests/lxc/104" />`; `action={<IconButton/>}` renders a sibling control, `pressProps={useLongPress(fn)}` |
| `DataTable` | `desk:` only, where the phone has a list of `ListRow`s: `<DataTable label="Services" rows={list} rowKey={(s) => s.id} to={(s) => path} columns={[{ key: "name", label: "Name", sort: (s) => s.name, render: (s) => s.name, className: "w-64" }]} actions={(s) => <IconButton className="size-8" …/>} onMenu={(s) => openMenu(s)} />`; `rows={undefined}` draws its placeholder, `group` puts heading rows between days or owners. Example: `node/ServicesTab.tsx` |
| `StatusDot` | `<StatusDot status="running" />` or `tone="ok|off|paused|warn|err|accent"` (shape changes with state) |
| `StatusBadge` | `<StatusBadge status={g.status} />` or `<StatusBadge tone="warn" label="read-only" />`; only exceptions get a pill, `tone="ok"` is a plain glyph and text |
| `Meta` / `Gap` | `<Meta items={["CT 112", up && `up ${up}`]} />`: short facts on one line, with a dot between them; empty items are left out, but `0` is shown, so write `!!flag && "…"` for PVE's 0/1 flags |
| `Meter` | `<Meter value={0.42} label="Memory" />`; pass a width in `className` (`"w-16 shrink-0"`) or it fills the row; `neutral`, `warnAt`, `critAt`, `size="md"`. No width transition: it costs a layout per frame after every poll |
| `MeterRow` | `<MeterRow label="local-lvm" hint="lvmthin" value={ratio(used,total)} detail={formatBytesPair(used,total)} detailRight="27 GiB free" />`; for a path, `tail` is its end, kept in view while the rest is cut (`splitPath`) |
| `Stat` | `<Stat label="CPU" icon={<Cpu size={14}/>} value="14" unit="%" sub="IO wait 0.3%" level={usageLevel(cpu)}><Sparkline .../></Stat>` |
| `Tabs` | `<Tabs label="Guest sections" items={[{value:"summary",label:"Summary"}]} value={tab} onChange={setTab} />` in `Page.toolbar` |
| `Segmented` | `<Segmented label="Timeframe" items={[{value:"hour",label:"1h"}]} value={tf} onChange={setTf} />` |
| `Chip` | `<Chip selected={f==="running"} count={14} onClick={…}>Running</Chip>` (filter toggle); `count={null}` on a chip or tab keeps the room of a count still loading |
| `Tag` / `TagList` | `<TagList tags={tags} tagStyle={useTagStyle()} />`: PVE web UI colours (honours `tag-style`), wraps so no tag is cut off; IP-looking tags render monospace. In a table `TagLine` with the `room` of its column: one line, and "+2" for the rest |
| `Button` | `<Button variant="primary|secondary|ghost|danger|danger-soft" size="sm|md|lg" icon={<Play size={18}/>} loading full to="/x">Start</Button>` |
| `IconButton` | `<IconButton label="Refresh" icon={<RotateCw size={20}/>} onClick={…} />` (`label` is required: it is the accessible name) |
| `BottomSheet` | `<BottomSheet open={open} onClose={close} title="media" subtitle="CT 112" footer={…}>…</BottomSheet>`; the body is inset by the gutter (do not add `px-gutter` to its content); `pad="none"` for edge-to-edge content (`KeyValue` with `border-y`, sticky `Tabs`, custom full-width rows), which then insets everything else itself with `px-gutter`/`mx-gutter` |
| `SheetFooter` | `footer={<SheetFooter onClose={close} busy={busy}><Button variant="primary" full loading={busy}>Save</Button></SheetFooter>}`: Cancel (or `cancelLabel="Back"`) beside the sheet's own button |
| `SheetAction` | `<SheetAction icon={<Power size={18}/>} label="Shutdown" description="Clean power off" tone="danger" disabled onClick={…} />` inside a `BottomSheet`; always spans the full sheet width, in a padded body too |
| `ConfirmSheet` | `<ConfirmSheet open onClose onConfirm={() => runTask(…)} title="Delete snapshot?" subject={name} subjectDetail="CT 104 on proxmox" message="…" confirmLabel="Delete" typeToConfirm={name} blocked={mutationBlock(me, vmid)} />` |
| `toast()` | `toast("Saved", { tone: "ok" })`, `toast("Failed", { tone: "error", detail })` from `lib/toast.ts` (`Toaster` is mounted once by the shell) |
| `Skeleton` | `<Skeleton className="h-4 w-24" />`; inside `<Card pad="none">`: `<SkeletonRows count={6} />`, `<SkeletonKeyValue count={3} />` for a `KeyValue`, `<SkeletonMeters count={4} />` for rows with a meter. Same height as what it stands for; invisible for the first 100 ms, so a quick answer replaces it without a flash |
| `After` | `<After ready={!q.isPending}>…</After>` around what stands below a list that is still loading: it keeps its place but is not drawn until then, so nothing on screen jumps when the list turns out longer than its placeholder |
| `EmptyState` | `<EmptyState icon={<Camera size={22}/>} title="No snapshots" description="…" action={<Button>Create</Button>} />`; `compact` is one quiet row, for a section that is normally empty |
| `ErrorState` | `<ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />` (only when there is no data at all) |
| `KeyValue` | `<Card pad="none"><KeyValue items={[{ label: "Kernel", value: k, mono: true, wrap: true }, cond && {...}]} /></Card>` |
| `SearchInput` | `<SearchInput value={q} onChange={setQ} placeholder="Name, ID, tag, IP" />`; "/" focuses it from anywhere on the page; a filter kept in `?q=` uses `const [q, setQ, flushQ] = useDebouncedUrlParam("q")` (`components/node/url.ts`) with `onBlur={flushQ}` and filters on `useDeferredValue(q)`: never write the URL per keystroke |
| `Freshness` | `<Freshness updatedAt={q.dataUpdatedAt} stale={q.isError} />` renders "updated just now" / "updated 20 s ago" / "updated 3 min ago" (10 s steps; all instances share one 10 s clock that pauses while the app is hidden). Shows nothing until the data is 2 minutes old or stale; `afterMs={0}` shows it always |
| `TapWord` | `<TapWord /> an address to copy it.` reads "Tap" on touch and "Click" with a mouse |
| `Sparkline` | `<Sparkline data={samples} max={1} label="CPU last hour" />` (inline SVG, no axes; pair with the value as text) |
| `TimeChart` | `<TimeChart label="CPU, last hour" x={epochSeconds} y={[cpu, iowait]} series={[{label:"CPU",color:1,fill:true},{label:"IO wait",color:2}]} format={(v)=>formatPercent(v,0)} />` (uPlot, lazy; ONE unit per chart, max 4 series); `dash: true` on a series draws a projection (null over the measured part, starting at the newest measured point, where the idle legend stays), `limit: true` draws a constant ceiling (total, maximum) as a thin neutral line left out of average and peak |
| `TextField` | `<TextField label="Name" value={v} onChange={setV} error={err?.errors?.name} hint="…" mono trailing={…} />` |
| `Textarea` | `<Textarea label="Notes" value={v} onChange={setV} rows={4} />` |
| `Select` | `<Select label="Storage" value={v} onChange={setV} options={[{value:"local",label:"local"}]} />`; `compact` for toolbars (36 px to look at, 44 px+ to touch: the wrapping `label`'s padding is the hit band, a native `select` cannot carry a `before:` layer) |
| `Markdown` | `<Markdown text={notes} collapsedHeight={240} />` sanitised Markdown (Proxmox notes); marked and DOMPurify load on demand, so `renderMarkdown(text)` lives in `MarkdownImpl.tsx` (import it lazily) |
| `Switch` | `<Switch label="Start at boot" description="…" checked={on} onChange={setOn} />` |

Shared, outside the kit: `components/GuestActionSheet.tsx` (power menu + confirm for one
guest; reuse it on the guest screen), `components/WakeHostButton.tsx`
(`<WakeHostButton hostId="home" />` sends a Wake-on-LAN packet to any host and shows
sent / waiting / online, renders nothing without `features.wol`; props `label`, `size`,
`variant`, `full`; progress is shared per host in `lib/wake.ts`, and
`useHostOnline(id)` says whether PVE answers; `components/HostDown.tsx` has what a screen shows when it does not), `lib/hooks.ts` (`useNow`, `useOnline`, `useLongPress`).

## Desktop (`desk:`, >= 1200 px)

Below 1200 px nothing may change: put every desktop difference behind `desk:` (or a container
query inside `desk:@container`), and use `useDesk()` from `lib/media.ts` only when the two
layouts need different elements. Load desktop-only parts lazily when they are not tiny; a
phone should not download them.

- `components/Sidebar.tsx` replaces the tab bar and holds the host menu. The space it takes is
  `var(--rail)`; anything fixed to the left edge uses that.
- `components/guest/GuestTable.tsx` replaces the guest cards. Its columns follow the width of
  the table, not of the window. Its rows are flex boxes, so a column's width goes on its header and on
  its cells.
- `components/guest/BulkActions.tsx` is the bar and dialog for the table's selected rows. The
  rules (who is acted on, who is skipped) are in `lib/bulk.ts`, pure and tested: a guest that
  was not listed when the dialog opened is never added. A bar fixed to the bottom calls
  `setBarInset()` so the task pill and toasts float above it. At
  `desk:` the dock shows at most four task pills, failed ones first, and links to the rest.
- `components/QuickSwitcher.tsx` is the Ctrl+K dialog (every width, loaded on first use). Add
  a new page or node tab to its `pageEntries`; ranking is in `lib/quick-search.ts`.
- `dense:` is `desk:` with a mouse (`useDense()`): controls are 36 px instead of 44, corners
  tighter. The tokens do most of it (`h-touch`, `h-field`, `rounded-card` follow it); use the
  variant for a height of your own. A touch screen of any width keeps the large sizes.
- A sheet that is only a list of `SheetAction`s takes `desktopMode="menu"`: a small menu at the
  button or right click that opened it (`lib/menu-anchor.ts` remembers where, nothing to pass).
  Descriptions become tooltips there. A long form or a detail view takes `"drawer"`.
- Rows in tables are one line, with their most used actions as icons at the end and the rest in
  a menu that a right click opens too (`openRowMenu`). j/k and the arrows move through the rows
  of any table whose links carry `data-row-link` (`useRowKeys`).
- `ListRow` goes on one line in a wide container; `BottomSheet` is a centred dialog.
- Detail screens use two columns. Page-level `full` buttons get `desk:w-auto desk:px-6`.
- Hover goes through `hover:` or `pressable`, which only answer to a real pointer. For "mouse
  and keyboard" (the console's key bar) use `useFinePointer()`, not the width.

## Conventions

**Say less.** Leave out any text the reader can act without. State each fact once per screen,
and no status that is as it should be ("active", "enabled" next to a green dot). Put
short facts on one line with `Meta`. No all-caps labels, coloured left borders, gradients or
pulsing dots; colour only for meaning. A button names its action. Tappable rows show a chevron
or another cue.

**Add a page.** Create `web/src/pages/MyPage.tsx` with a default export that returns
`<Page …>`, then register it in `web/src/router.tsx` with
`page("my/path/:id", () => import("./pages/MyPage.tsx"))`. Each route is lazy and has its
own error boundary. The document scrolls (not the Page), so the router restores scroll on
back; never add your own full-height scroll container except with `fill`.

**Long lists.** `row-cv` on a row lets the browser skip it while it is off screen. Every such element
costs a little on each frame, so a list of hundreds groups its rows with `groupRows`:
`components/guest/GuestRows.tsx` does that for both guest lists. Every row is whole, wherever it is.
CPU and memory, which each poll changes in all of them, are `guest-figures`, written without React.
Their icons come from the style sheet: `<IconButton icon={null} className="icon-more [--icon:20px]" />`.

**Read data.** Use the hooks in `lib/queries.ts`. Guests, storages and the node come from
ONE shared poll (`useResources`, `useGuests`, `useStorages`, `useGuest(type, vmid)`): never
fetch `cluster/resources` yourself. New queries use `useQuery` with a key under
`["pve", …]`, `pve.get(pvePath("nodes", node, …), params, signal)`, a `refetchInterval`
(`POLL_MS`/`SLOW_POLL_MS`) and `placeholderData: keepPreviousData`.

**Several Proxmox hosts.** The server may manage several hosts; the device's choice is in
`lib/host.ts` and `request()`/`wsUrl()` send it on every call, so always go through
`pve.*`, `app.*` and `wsUrl()`. Keep host data under `["pve", …]` or `["host", …]` keys:
`switchHost` drops exactly those and remounts the shell. Keep any other per-host client
state (stores, localStorage) keyed by `getHostId()`. `useSession()` already gives the
selected host's `node`, `protectedVmids` and `features`.

**Several nodes (clusters).** `useNodeName()` is the node PVE_URL points at, the only one
SSH reaches (sensors, reboot check, root shell, upgrade). For anything per node use the
guest's `g.node`, or `useSelectedNode(param)` / `useNodes()` / `useIsCluster()` from
`lib/cluster-queries.ts`; node-level links add `nodeQuery(node, local)` (`?node=`). Cluster UI
(picker, Migrate, HA, Ceph) renders only when `useIsCluster()`, so a standalone node never
asks for `cluster/ha` or Ceph.

**Selectable text.** On touch screens nothing is selectable by default (`styles.css`), so a
tap or long-press on a label does not select a word and open Chrome's Touch to Search bar.
Text people copy (addresses, ids, volume ids, versions, commands, server error messages,
notes, logs) opts back in with both `select-text` and `tabIndex={-1}` on the element that
holds it; Chrome ignores taps on focusable text. `KeyValue` values, `ErrorState`, field
errors, toast details, `Markdown`, `LogViewer` and `<Notice copyable>` already do. A box that
scrolls sideways takes `tabIndex={0}` instead, so the keyboard can still reach it. Never add them inside a button, link, label
or other tappable row, or to titles, labels, hints and plain metrics.

**Render states.** `!data && isError` -> `ErrorState` with retry; `!data` -> `Skeleton`;
empty list -> `EmptyState`; otherwise render the data even when the last poll failed (the
shell shows a pill that names who does not answer, with the data age). A host that gives no
answer at all is handled once for every screen, by `HostScreen` in the shell. Errors from a
request go through `explainError()` (`lib/api.ts`). Every number goes through
`lib/format.ts`, which renders a dash for missing values.

**Run a mutation and track its task.** Never call `pve.post` bare:

```ts
await runTask(`Snapshot ${guestName(g)}`, () =>
  pve.post(pvePath("nodes", g.node, g.type, g.vmid, "snapshot"), { snapname }));
```

`runTask` (in `lib/tasks.ts`) tracks a returned UPID in the pill above the bottom nav
(running -> green OK / red with the exit status, tap opens `/tasks/<upid>`), refreshes
every `["pve"]` query when the task ends, and shows an error toast when the request is
refused. Pass `{ rethrow: true }` to handle `ApiError.errors` in a form. Mutations are
never retried automatically.

**Confirm destructive actions.** Anything that stops, reboots, deletes, rolls back or
overwrites goes through `ConfirmSheet` with the guest name as `subject` and a verb +
target as `confirmLabel` ("Stop CT 112"). Irreversible actions (destroy, rollback, wipe)
also set `typeToConfirm`. Before offering any mutation check
`mutationBlock(useSession(), vmid)`: when it returns a string, disable the control and
show that text (read-only server, protected guest). The server exempts two things on a
protected guest: creating a snapshot (`mutationBlock(me, vmid, "snapshot-create")`, still
blocked by read-only), cloning it (`"clone-source"`; check the new id with
`mutationBlock(me, newid)`) and opening a console (`"console"`, never blocked). Power actions already do all of this
in `GuestActionSheet` / `runPowerAction`.

**Pull to refresh.** `components/PullToRefresh.tsx` is mounted once by the app shell (not
on `/console`); screens add nothing. On touch, at the very top of the document, a pull
that is mostly vertical within the first 10 px shows a pill under the `Page` header (it
reads `[data-page-header]` for the position, so the toolbar and safe area are included),
following the finger with resistance; past 68 px a release runs
`queryClient.refetchQueries({ type: "active" })` (no reload) and the pill spins until those
settle, at least 400 ms and at most 15 s. Failures show the usual way (`ErrorState`, the connection pill);
there is no toast. It never starts with a sheet open, on a `fill` page
(`[data-page-fill]`), in an input, inside an inner scroller that is not at its top, or for
a mouse; mark anything else that owns vertical drags with `data-no-pull`. The touchmove
listener is non-passive only during an eligible gesture, and `preventDefault` is called only
on moves that head down (before the 10 px lock too: at the top the browser has nothing to
scroll that way, and one unclaimed move would make every later one uncancelable). Reduced motion: no rubber band, the pill fades in place. The curve and
state machine are in `lib/pull-refresh.ts` (unit tested); `web/scripts/e2e-pull-refresh.mjs`
drives it with touch events. `overscroll-behavior-y: none` on `html` stays: it stops the
browser's own pull-to-refresh and iOS bounce from doubling up with this one.

**Scrolling boxes.** A scrollbar takes room with a mouse on Windows and Linux, so a box whose
content can grow past it must not get narrower when it does: `[scrollbar-gutter:stable]`, and to keep both sides as wide, `pl-4` on the box, `pr-scroll-4` on its
child and `@container` on its parent (`Sidebar.tsx`, `BottomSheet.tsx`). The page itself reserves
nothing: `#root` is as wide as the window and the scrollbar lies over its right margin. What is
`fixed` and centred over the page takes `inset-x-page`, not `inset-x-0`. The look of scrollbars is
in `styles.css`; `scrollbar-width` or `scrollbar-color` on a box would switch it off in Chrome.

**Sheets.** Forms and messages go straight into a `BottomSheet` (its body already has
the gutter; wrap fields in `space-y-4`). Back, the scrim, a drag and Escape close the top
sheet (`lib/sheets.ts`; no history entries). A sheet with a `footer` asks before they discard
typed or changed fields; mark a field that holds nothing to lose with `data-no-draft` (search
fields are skipped already). X, Cancel and a save close at once. Action menus are a
`BottomSheet` of `SheetAction` rows; open the `ConfirmSheet` after closing the menu (see
`GuestActionSheet`). Use `pad="none"` only when something in the sheet must touch both edges,
and then give every other block `px-gutter` (see `RuleSheet`, `VolumeSheet`).
