import { Check, ChevronDown, Download, HardDrive, PackageOpen, TrendingUp, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { cx } from "../lib/cx.ts";
import { isThinStorage } from "../lib/capacity.ts";
import { TF_VALUES, TIMEFRAMES } from "../components/node/timeframes.ts";
import { useUrlParam } from "../components/node/url.ts";
import { ContentBrowser } from "../components/storage/ContentBrowser.tsx";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { StorageContent, StorageState } from "../components/storage/StorageBits.tsx";
import { Provisioned } from "../components/storage/Provisioned.tsx";
import { DownloadUrlSheet } from "../components/storage/DownloadUrlSheet.tsx";
import { StorageBackups } from "../components/backup/StorageBackups.tsx";
import { downloadContents } from "../lib/downloads.ts";
import type { PageReads } from "../lib/ahead.ts";
import { useDesk } from "../lib/media.ts";
import { findForecast, forecastLevel, forecastQuery, forecastSentence, usageChart, useStorageForecasts } from "../lib/forecast.ts";
import type { StorageForecast } from "../lib/forecast.ts";
import { formatBytes, formatBytesPair, formatPercent, ratio } from "../lib/format.ts";
import { mutationBlock, selectedNodeName, useNodeName, useSession } from "../lib/queries.ts";
import type { RrdTimeframe } from "../lib/queries.ts";
import { downsample } from "../lib/node-queries.ts";
import type { RrdRow } from "../lib/node-queries.ts";
import { storageReads, useNodeStorages, useStorageRrd } from "../lib/storage-queries.ts";
import {
  BottomSheet,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Meta,
  MeterRow,
  Page,
  Section,
  Segmented,
  SheetAction,
  Skeleton,
  TimeChart,
} from "../components/ui/index.ts";

const SERIES = [
  { label: "Used", color: 1 as const, fill: true },
  { label: "Total", color: 4 as const, limit: true },
];
const PROJECTED = [...SERIES, { label: "Forecast", color: 2 as const, dash: true }];
/** Timeframes long enough for a projection, and how far it runs (share of the shown span). */
const PROJECT: Partial<Record<RrdTimeframe, number>> = { week: 0.5, month: 0.5, year: 0.25 };

const dateFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** A growing storage's sentence takes two lines. Every forecast gets that height, so the card
 *  is as tall while it loads as after. */
const FORECAST_HEIGHT = "min-h-[calc(38px+59px*var(--text-scale))]";

function ForecastCard({ f, loading }: { f: StorageForecast | undefined; loading: boolean }) {
  if (!f && loading) return <Skeleton className={cx(FORECAST_HEIGHT, "rounded-card")} />;
  const level = forecastLevel(f);
  const when =
    f?.trend === "growing" && f.full100At !== null && (f.daysTo100 ?? 0) > 0
      ? `Full around ${dateFmt.format(f.full100At * 1000)}`
      : f?.trend === "steady"
        ? "Not filling up"
        : undefined;
  const basis =
    f && f.trend !== "unknown"
      ? `trend of the last ${Math.max(1, Math.round(Math.min(f.spanDays, 30)))} days`
      : "The forecast needs about a week of usage history";
  return (
    <Card className={cx(FORECAST_HEIGHT, "flex flex-col justify-center")}>
      <div className="flex items-start gap-2 text-15 font-semibold leading-snug">
        {level === "normal" ? (
          <TrendingUp size={18} className="mt-0.5 shrink-0 text-fg-2" aria-hidden />
        ) : (
          <TriangleAlert size={18} className={`mt-0.5 shrink-0 ${level === "crit" ? "text-err" : "text-warn"}`} aria-label={level === "crit" ? "critical" : "warning"} />
        )}
        <span className="num">{forecastSentence(f)}</span>
      </div>
      <p className="num mt-1 pl-[26px] text-13 leading-snug text-fg-2"><Meta items={[when, basis]} /></p>
    </Card>
  );
}

function UsageHistory({ node, storage, forecast }: { node: string; storage: string; forecast: StorageForecast | undefined }) {
  const [tf, setTf] = useUrlParam<RrdTimeframe>("tf", "day", TF_VALUES);
  const rrd = useStorageRrd(node, storage, tf);
  const chart = useMemo(() => {
    const rows = downsample((rrd.data ?? []) as RrdRow[]);
    return usageChart(rows, forecast, PROJECT[tf] ?? 0);
  }, [rrd.data, forecast, tf]);
  const long = TIMEFRAMES.find((t) => t.value === tf)?.long ?? tf;
  return (
    <Section title="Usage history">
      <Card>
        <Segmented label="Timeframe" items={TIMEFRAMES} value={tf} onChange={setTf} className="mb-3 flex w-full" />
        {!rrd.data && rrd.isError ? (
          <ErrorState error={rrd.error} onRetry={() => void rrd.refetch()} retrying={rrd.isFetching} className="py-6" />
        ) : rrd.data && chart.x.length < 2 ? (
          <p className="py-8 text-center text-13 text-fg-2">No usage history for the {long} yet.</p>
        ) : (
          // The axis and the legend are only as wide as their numbers: the chart is laid out
          // while the history loads, for its height, and drawn once it has them.
          <div className="relative">
            <div className={rrd.data ? undefined : "invisible"}>
              <TimeChart
                label={`Used and total space of ${storage}, ${long}${chart.projected ? ", with the forecast" : ""}`}
                x={chart.x}
                y={chart.y}
                series={chart.projected ? PROJECTED : SERIES}
                format={(v) => formatBytes(v)}
                yUnit="bytes"
                height={150}
              />
            </div>
            {!rrd.data && <Skeleton className="absolute inset-0" />}
          </div>
        )}
      </Card>
    </Section>
  );
}

export const reads: PageReads = ({ params }) => {
  const node = selectedNodeName();
  return node ? [...storageReads(node, params.storage), forecastQuery] : [];
};

export default function StorageDetail() {
  const { storage = "" } = useParams();
  const navigate = useNavigate();
  const node = useNodeName();
  const list = useNodeStorages(node);
  const storages = list.data ?? [];
  const canSwitch = storages.length > 1;
  const st = storages.find((s) => s.storage === storage);
  const offline = !!st && (st.enabled === 0 || st.active === 0);
  const me = useSession();
  const [downloading, setDownloading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const downloadable = st && !offline ? downloadContents(st) : [];
  const block = mutationBlock(me);
  const desk = useDesk();
  const forecasts = useStorageForecasts();
  const forecast = findForecast(forecasts.data, node, storage);

  return (
    <Page
      desk
      back="/storage"
      parent={{ label: "Storage", to: "/storage" }}
      actions={
        desk && st && downloadable.length > 0 ? (
          <div className="flex gap-2">
            {downloadable.includes("vztmpl") && (
              <Button size="sm" icon={<PackageOpen size={16} aria-hidden />} to={`/storage/library/templates?storage=${encodeURIComponent(st.storage)}`}>
                CT templates
              </Button>
            )}
            <Button size="sm" icon={<Download size={16} aria-hidden />} disabled={!!block} title={block} onClick={() => setDownloading(true)}>
              Download from URL
            </Button>
          </div>
        ) : undefined
      }
      title={
        canSwitch ? (
          <button
            type="button"
            onClick={() => setSwitching(true)}
            aria-label={`${storage}. Switch storage`}
            aria-haspopup="dialog"
            className="pressable tap-area -my-1 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-control py-1 text-left"
          >
            <span className="truncate">{storage}</span>
            <ChevronDown size={18} strokeWidth={2.5} className="-ml-0.5 shrink-0 text-fg-2" aria-hidden />
          </button>
        ) : (
          storage
        )
      }
      subtitle={
        st ? (
          `${st.type ?? "storage"} on ${node ?? "node"}`
        ) : list.isError || (list.data && !list.isPlaceholderData) ? undefined : (
          ""
        )
      }
    >
      {!list.data ? (
        list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} retrying={list.isFetching} />
        ) : (
          <Skeleton className="mb-5 h-[118px] rounded-card" />
        )
      ) : !st && list.isPlaceholderData ? (
        // The shared poll leaves out disabled storages: only the full list can say it is not there.
        <Skeleton className="mb-5 h-[118px] rounded-card" />
      ) : !st ? (
        <EmptyState
          icon={<HardDrive size={22} aria-hidden />}
          title="No such storage"
          description={`${node} has no storage called "${storage}".`}
        />
      ) : (
        <div className="desk:grid desk:grid-cols-[minmax(0,20rem)_minmax(0,1fr)] desk:items-start desk:gap-x-6">
          <div className="min-w-0">
            <Section>
              <Card>
                <MeterRow
                  label="Usage"
                  value={offline ? undefined : (st.used_fraction ?? ratio(st.used, st.total))}
                  detail={offline ? "No usage data" : formatBytesPair(st.used, st.total)}
                  detailRight={offline ? undefined : `${formatBytes(st.avail)} free`}
                />
                {node && !offline && !!st.total && isThinStorage(st.type) && /\b(images|rootdir)\b/.test(st.content ?? "") && (
                  <Provisioned key={`${node}/${st.storage}`} node={node} storage={st.storage} total={st.total} />
                )}
                <div className="mt-3 flex flex-wrap items-center gap-1.5 empty:hidden">
                  <StorageState st={st} />
                  <StorageContent st={st} />
                </div>
              </Card>
              {desk && downloadable.length > 0 && block && <p className="mt-2 text-13 leading-snug text-fg-2">{block}</p>}
              {!desk && downloadable.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button className="grow whitespace-nowrap" icon={<Download size={18} className="max-[380px]:hidden" aria-hidden />} disabled={!!block} onClick={() => setDownloading(true)}>
                    Download from URL
                  </Button>
                  {downloadable.includes("vztmpl") && (
                    <Button className="grow whitespace-nowrap" icon={<PackageOpen size={18} className="max-[380px]:hidden" aria-hidden />} to={`/storage/library/templates?storage=${encodeURIComponent(st.storage)}`}>
                      CT templates
                    </Button>
                  )}
                  {block && <p className="w-full text-13 leading-snug text-fg-2">{block}</p>}
                </div>
              )}
            </Section>
            {node && (
              <>
                <StorageBackups storage={storage} type={st.type} content={st.content} />
                {!offline && (
                  <Section title="Forecast">
                    <ForecastCard f={forecast} loading={forecasts.isPending} />
                  </Section>
                )}
                <UsageHistory node={node} storage={storage} forecast={offline ? undefined : forecast} />
              </>
            )}
          </div>
          {node && (
            <div className="min-w-0">
              {offline ? (
                <EmptyState title="Storage is not active" description="Its content cannot be listed while it is offline or disabled." />
              ) : (
                <ContentBrowser node={node} storage={storage} />
              )}
            </div>
          )}
        </div>
      )}
      {node && st && downloadable.length > 0 && (
        <DownloadUrlSheet
          open={downloading}
          onClose={() => setDownloading(false)}
          node={node}
          storage={st.storage}
          content={downloadable.includes("iso") ? "iso" : downloadable[0]}
        />
      )}
      {canSwitch && (
        <BottomSheet
          pad="none"
          open={switching}
          onClose={() => setSwitching(false)}
          title="Switch storage"
          desktopMode="menu"
          subtitle={node ? `${storages.length} storages on ${node}` : `${storages.length} storages`}
        >
          {storages.map((item) => {
            const itemOffline = item.enabled === 0 || item.active === 0;
            const itemUsed = itemOffline ? undefined : (item.used_fraction ?? ratio(item.used, item.total));
            const itemStatus = item.enabled === 0 ? "disabled" : item.active === 0 ? "offline" : <Meta items={[`${formatPercent(itemUsed, 0)} used`, `${formatBytes(item.avail)} free`]} />;
            return (
              <SheetAction
                key={item.storage}
                icon={<HardDrive size={18} aria-hidden />}
                label={item.storage}
                description={<span className="num"><Meta items={[item.type ?? "storage", itemStatus]} /></span>}
                // A menu has no second line: what is used goes to the right.
                trailing={
                  <>
                    {desk && !itemOffline && <span className="num text-xs text-fg-2">{formatPercent(itemUsed, 0)}</span>}
                    {desk && itemOffline && <span className="text-xs text-fg-2">{itemStatus}</span>}
                    {item.storage === storage ? <Check size={desk ? 16 : 20} className="text-accent" aria-label="selected" /> : undefined}
                  </>
                }
                onClick={() => {
                  setSwitching(false);
                  if (item.storage !== storage) {
                    void navigate(`/storage/${encodeURIComponent(item.storage)}`, { replace: true });
                  }
                }}
              />
            );
          })}
        </BottomSheet>
      )}
      <DockSpacer />
    </Page>
  );
}
