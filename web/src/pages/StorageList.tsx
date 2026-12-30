import { Archive, CalendarClock, ChevronRight, Disc3, HardDrive, PackageOpen, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { StorageContent, StorageState } from "../components/storage/StorageBits.tsx";
import { FullHint } from "../components/storage/FullHint.tsx";
import type { PageReads } from "../lib/ahead.ts";
import { findForecast, forecastLevel, forecastQuery, fullHint, useStorageForecasts, type StorageForecast } from "../lib/forecast.ts";
import { cx } from "../lib/cx.ts";
import { useDesk } from "../lib/media.ts";
import { formatBytes, formatBytesPair, formatPercent, ratio } from "../lib/format.ts";
import { POLL_MS, selectedNodeName, useNodeName, useResources } from "../lib/queries.ts";
import { contentLabel, splitContent, storageReads, storageTotals, useNodeStorages } from "../lib/storage-queries.ts";
import type { NodeStorage } from "../lib/storage-queries.ts";
import { Button, Card, DataTable, EmptyState, ErrorState, Freshness, Gap, ListRow, Meter, MeterRow, Page, Section, Skeleton, usageLevel } from "../components/ui/index.ts";

function StorageCard({ st, forecast }: { st: NodeStorage; forecast: StorageForecast | undefined }) {
  const offline = st.enabled === 0 || st.active === 0;
  const used = offline ? undefined : (st.used_fraction ?? ratio(st.used, st.total));
  return (
    // The meter carries a filling storage and the badge an offline one: no tinted card on top.
    <Card pad="none" className="divide-y-0 transition-[transform,border-color] duration-150 pressable-tile hover:border-line-strong">
      <Link to={`/storage/${encodeURIComponent(st.storage)}`} className="group pressable block p-4">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <MeterRow
              label={st.storage}
              hint={st.type}
              value={used}
              detail={offline ? "No usage data" : formatBytesPair(st.used, st.total)}
              detailRight={
                offline ? undefined : (
                  <>
                    {formatBytes(st.avail)} free
                    <FullHint f={forecast} />
                  </>
                )
              }
            />
          </div>
          <ChevronRight
            size={18}
            className="-mr-1 mt-0.5 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5"
            aria-hidden
          />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5 empty:hidden">
          <StorageState st={st} />
          <StorageContent st={st} />
        </div>
      </Link>
    </Card>
  );
}

const isOffline = (st: NodeStorage) => st.enabled === 0 || st.active === 0;
const usedFraction = (st: NodeStorage) => (isOffline(st) ? undefined : (st.used_fraction ?? ratio(st.used, st.total)));
const contentText = (st: NodeStorage) => splitContent(st.content).map((t) => contentLabel(t, true)).join(", ");

/** The meter and its percent, with an icon when it is filling up (never colour alone). */
function Usage({ st }: { st: NodeStorage }) {
  const used = usedFraction(st);
  if (used === undefined) return <span className="num">–</span>;
  const level = usageLevel(used);
  return (
    <span className="flex items-center gap-2">
      <Meter value={used} label={`${st.storage} usage`} className="min-w-0 flex-1" />
      <span className={cx("num flex w-14 shrink-0 items-center justify-end gap-1 font-medium", level === "crit" ? "text-err" : level === "warn" ? "text-warn" : "text-fg")}>
        {level !== "normal" && <TriangleAlert size={13} aria-label={level === "crit" ? "critical" : "warning"} />}
        {formatPercent(used, 0)}
      </span>
    </span>
  );
}

function StorageTable({ list, forecasts, node }: { list: NodeStorage[] | undefined; forecasts: StorageForecast[] | undefined; node: string | undefined }) {
  const forecast = (st: NodeStorage) => findForecast(forecasts, node, st.storage);
  return (
    <DataTable
      label="Storages"
      rows={list}
      rowKey={(st) => st.storage}
      to={(st) => `/storage/${encodeURIComponent(st.storage)}`}
      muted={isOffline}
      skeleton={4}
      columns={[
        {
          key: "name",
          label: "Storage",
          className: "w-40",
          sort: (st) => st.storage,
          render: (st) => (
            <span className="flex items-center gap-2">
              <span className="truncate">{st.storage}</span>
              <StorageState st={st} />
            </span>
          ),
        },
        { key: "type", label: "Type", className: "w-20", sort: (st) => st.type, render: (st) => st.type },
        { key: "usage", label: "Usage", className: "w-40", sort: usedFraction, render: (st) => <Usage st={st} /> },
        {
          key: "used",
          label: "Used / total",
          className: "w-32",
          align: "right",
          sort: (st) => (isOffline(st) ? undefined : st.used),
          render: (st) => (isOffline(st) ? "–" : formatBytesPair(st.used, st.total)),
        },
        {
          key: "free",
          label: "Free",
          className: "hidden w-24 @5xl:table-cell",
          align: "right",
          sort: (st) => (isOffline(st) ? undefined : st.avail),
          render: (st) => (isOffline(st) ? "–" : formatBytes(st.avail)),
        },
        {
          key: "forecast",
          label: "Forecast",
          className: "w-28",
          // Soonest first: the sort treats a number as "largest first".
          sort: (st) => {
            const f = forecast(st);
            return fullHint(f) ? -(f?.daysTo100 ?? 0) : undefined;
          },
          render: (st) => {
            const f = forecast(st);
            const text = isOffline(st) ? undefined : fullHint(f);
            const level = forecastLevel(f);
            return text ? <span className={cx("num", level === "crit" ? "text-err" : level === "warn" && "text-warn")}>{text}</span> : "–";
          },
        },
        { key: "content", label: "Content", sort: contentText, render: (st) => <span title={contentText(st)}>{contentText(st) || "–"}</span> },
        { key: "shared", label: "Shared", className: "w-24", sort: (st) => (st.shared === 1 ? "yes" : "no"), render: (st) => (st.shared === 1 ? "yes" : "no") },
      ]}
    />
  );
}

/** Every storage counted together, on one line. */
function TotalBar({ totals }: { totals: ReturnType<typeof storageTotals> }) {
  const used = ratio(totals.used, totals.total);
  return (
    <Card className="flex items-center gap-4 py-2.5 text-13">
      <span className="shrink-0 font-medium">All storages</span>
      <span className="num shrink-0 font-semibold">{formatPercent(used, 0)}</span>
      <Meter value={used} label="All storages" size="md" className="min-w-0 flex-1" />
      <span className="num shrink-0 text-fg-2">
        {formatBytesPair(totals.used, totals.total)} used
        <Gap />
        {formatBytes(totals.avail)} free
      </span>
      {totals.offline > 0 && <span className="num shrink-0 text-warn">{totals.offline} offline, not counted</span>}
    </Card>
  );
}

const ignore = () => null;

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), forecastQuery] : [];
};

export default function StorageList() {
  const node = useNodeName();
  const q = useNodeStorages(node);
  const forecasts = useStorageForecasts().data;
  const list = q.data;
  // While the list loads, the shared poll stands in for it (storagesSoFar): poll and follow it until then.
  // The props are named because a result nobody reads re-renders on every change of the poll.
  const loaded = !!list && !q.isPlaceholderData;
  useResources(loaded ? ignore : undefined, { interval: loaded ? false : POLL_MS, notifyOnChangeProps: ["data"] });

  const desk = useDesk();
  const totals = list ? storageTotals(list) : undefined;
  const used = totals ? ratio(totals.used, totals.total) : undefined;

  return (
    <Page
      desk
      title="Storage"
      actions={
        desk ? (
          <div className="flex gap-2">
            <Button size="sm" to="/backups" icon={<Archive size={16} aria-hidden />}>
              Backups
            </Button>
            <Button size="sm" to="/storage/library/iso" icon={<Disc3 size={16} aria-hidden />}>
              ISO images
            </Button>
            <Button size="sm" to="/storage/library/templates" icon={<PackageOpen size={16} aria-hidden />}>
              CT templates
            </Button>
          </div>
        ) : undefined
      }
      subtitle={
        list ? (
          <span className="num">
            {list.length} {list.length === 1 ? "storage" : "storages"} on {node}
            {q.isError && (
              <>
               <Gap />
                <Freshness updatedAt={q.dataUpdatedAt} stale />
              </>
            )}
          </span>
        ) : q.isError ? undefined : (
          ""
        )
      }
    >
      {!list ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : desk ? (
          <div className="space-y-4">
            <Skeleton className="h-[42px] rounded-card" />
            <StorageTable list={undefined} forecasts={undefined} node={node} />
          </div>
        ) : (
          <div className="space-y-3">
            <Skeleton className="h-[104px] rounded-card" />
            <Skeleton className="h-[118px] rounded-card" />
            <Skeleton className="h-[118px] rounded-card" />
          </div>
        )
      ) : list.length === 0 ? (
        <EmptyState icon={<HardDrive size={22} aria-hidden />} title="This node has no storage" />
      ) : desk ? (
        <div className="space-y-4">
          {totals && <TotalBar totals={totals} />}
          <StorageTable list={list} forecasts={forecasts} node={node} />
        </div>
      ) : (
        <>
          {totals && (
            <Section>
              <Card>
                <div className="flex items-baseline justify-between gap-3">
                  <div className="text-xs font-medium text-fg-2">All storages</div>
                  <div className="num text-xs text-fg-2">{formatBytes(totals.avail)} free</div>
                </div>
                <div className="num mt-1 flex items-baseline gap-2">
                  <span className="text-26 font-semibold leading-8 tracking-[-0.02em]">
                    {formatPercent(used, 0)}
                  </span>
                  <span className="text-sm text-fg-2">{formatBytesPair(totals.used, totals.total)} used</span>
                </div>
                <Meter value={used} label="All storages" size="md" className="mt-2.5 w-full" />
                {totals.offline > 0 && (
                  <p className="num mt-2.5 text-xs text-warn">
                    {totals.offline} {totals.offline === 1 ? "storage is" : "storages are"} offline and not counted.
                  </p>
                )}
              </Card>
            </Section>
          )}
          <Section>
            <div className="space-y-3">
              {list.map((st) => (
                <StorageCard key={st.storage} st={st} forecast={findForecast(forecasts, node, st.storage)} />
              ))}
            </div>
          </Section>
          <Section title="Backups">
            <Card pad="none">
              <ListRow
                leading={<Archive size={20} className="text-fg-2" aria-hidden />}
                title="Backup coverage"
                subtitle="Last backup per guest, copies, jobs, orphans"
                chevron
                to="/backups"
              />
              <ListRow
                leading={<CalendarClock size={20} className="text-fg-2" aria-hidden />}
                title="Backup jobs"
                subtitle="Schedules, retention, run now"
                chevron
                to="/backups?tab=jobs"
              />
            </Card>
          </Section>
          <Section title="Images and templates">
            <Card pad="none">
              <ListRow
                leading={<Disc3 size={20} className="text-fg-2" aria-hidden />}
                title="ISO images"
                subtitle="Installers on every storage, or from a URL"
                chevron
                to="/storage/library/iso"
              />
              <ListRow
                leading={<PackageOpen size={20} className="text-fg-2" aria-hidden />}
                title="CT templates"
                subtitle="Download container templates"
                chevron
                to="/storage/library/templates"
              />
            </Card>
          </Section>
        </>
      )}
      <DockSpacer />
    </Page>
  );
}
