import { Archive, CalendarClock, ChevronRight, Disc3, HardDrive, PackageOpen } from "lucide-react";
import { Link } from "react-router";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { ContentTags, StorageState } from "../components/storage/StorageBits.tsx";
import { FullHint } from "../components/storage/FullHint.tsx";
import { cx } from "../lib/cx.ts";
import { findForecast, useStorageForecasts, type StorageForecast } from "../lib/forecast.ts";
import { formatBytes, formatBytesPair, formatPercent, ratio } from "../lib/format.ts";
import { useNodeName, useStorages } from "../lib/queries.ts";
import { storageTotals, useNodeStorages } from "../lib/storage-queries.ts";
import type { NodeStorage } from "../lib/storage-queries.ts";
import { Card, EmptyState, ErrorState, Freshness, ListRow, Meter, MeterRow, Page, Section, Skeleton, usageLevel, type CardTone } from "../components/ui/index.ts";

const CARD_HOVER: Record<CardTone, string> = {
  default: "hover:border-line-strong",
  warn: "hover:border-warn/60",
  err: "hover:border-err/60",
  ok: "hover:border-ok/60",
  accent: "hover:border-accent/60",
};

function StorageCard({ st, forecast }: { st: NodeStorage; forecast: StorageForecast | undefined }) {
  const offline = st.enabled === 0 || st.active === 0;
  const used = offline ? undefined : (st.used_fraction ?? ratio(st.used, st.total));
  const level = usageLevel(used);
  const tone: CardTone = offline
    ? st.enabled === 0
      ? "warn"
      : "err"
    : level === "crit"
      ? "err"
      : level === "warn"
        ? "warn"
        : "default";
  return (
    <Card
      tone={tone}
      pad="none"
      className={cx("divide-y-0 transition-[transform,border-color] duration-150 pressable-tile", CARD_HOVER[tone])}
    >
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
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <StorageState st={st} />
          <ContentTags content={st.content} />
        </div>
      </Link>
    </Card>
  );
}

export default function StorageList() {
  const node = useNodeName();
  const q = useNodeStorages(node);
  const forecasts = useStorageForecasts().data;
  // The shared poll already knows the storages: show them while the detailed list loads.
  const shared = useStorages().data;
  const list: NodeStorage[] | undefined =
    q.data ??
    shared?.map((s) => {
      const st: NodeStorage = { storage: s.storage };
      if (s.plugintype) st.type = s.plugintype;
      if (s.content) st.content = s.content;
      if (s.disk !== undefined) st.used = s.disk;
      if (s.maxdisk !== undefined) {
        st.total = s.maxdisk;
        st.avail = Math.max(0, s.maxdisk - (s.disk ?? 0));
      }
      if (s.shared !== undefined) st.shared = s.shared;
      st.active = s.status === undefined || s.status === "available" ? 1 : 0;
      return st;
    });

  const totals = list ? storageTotals(list) : undefined;
  const used = totals ? ratio(totals.used, totals.total) : undefined;
  const level = usageLevel(used);

  return (
    <Page
      desk
      title="Storage"
      subtitle={
        list ? (
          <span className="num">
            {list.length} {list.length === 1 ? "storage" : "storages"} on {node}
            {q.isError && (
              <>
                {" · "}
                <Freshness updatedAt={q.dataUpdatedAt} stale />
              </>
            )}
          </span>
        ) : undefined
      }
    >
      {!list ? (
        q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <div className="space-y-3">
            <Skeleton className="h-[104px] rounded-card" />
            <Skeleton className="h-[118px] rounded-card" />
            <Skeleton className="h-[118px] rounded-card" />
          </div>
        )
      ) : list.length === 0 ? (
        <EmptyState icon={<HardDrive size={22} aria-hidden />} title="No storage" description="This node has no storage configured." />
      ) : (
        <>
          {totals && (
            <Section>
              <Card tone={level === "crit" ? "err" : level === "warn" ? "warn" : "default"}>
                <div className="flex items-baseline justify-between gap-3">
                  <div className="text-xs font-medium text-fg-2">All storages</div>
                  <div className="num text-xs text-fg-2">{formatBytes(totals.avail)} free</div>
                </div>
                <div className="num mt-1 flex items-baseline gap-2">
                  <span
                    className={
                      level === "crit"
                        ? "text-26 font-semibold leading-8 tracking-[-0.02em] text-err"
                        : level === "warn"
                          ? "text-26 font-semibold leading-8 tracking-[-0.02em] text-warn"
                          : "text-26 font-semibold leading-8 tracking-[-0.02em]"
                    }
                  >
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
            <div className="space-y-3 desk:grid desk:grid-cols-3 desk:gap-3 desk:space-y-0">
              {list.map((st) => (
                <StorageCard key={st.storage} st={st} forecast={findForecast(forecasts, node, st.storage)} />
              ))}
            </div>
          </Section>
          <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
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
                subtitle="Installers on every storage, download from a URL"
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
          </div>
        </>
      )}
      <DockSpacer />
    </Page>
  );
}
