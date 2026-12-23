import { Download, HardDrive, PackageOpen, TrendingUp, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { useParams } from "react-router";
import { TF_VALUES, TIMEFRAMES } from "../components/node/timeframes.ts";
import { useUrlParam } from "../components/node/url.ts";
import { ContentBrowser } from "../components/storage/ContentBrowser.tsx";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { ContentTags, StorageState } from "../components/storage/StorageBits.tsx";
import { DownloadUrlSheet } from "../components/storage/DownloadUrlSheet.tsx";
import { StorageBackups } from "../components/backup/StorageBackups.tsx";
import { downloadContents } from "../lib/downloads.ts";
import { findForecast, forecastLevel, forecastSentence, usageChart, useStorageForecasts } from "../lib/forecast.ts";
import type { StorageForecast } from "../lib/forecast.ts";
import { formatBytes, formatBytesPair, ratio } from "../lib/format.ts";
import { mutationBlock, useNodeName, useSession } from "../lib/queries.ts";
import type { RrdTimeframe } from "../lib/queries.ts";
import { downsample } from "../lib/node-queries.ts";
import type { RrdRow } from "../lib/node-queries.ts";
import { useNodeStorages, useStorageRrd } from "../lib/storage-queries.ts";
import { Button, Card, EmptyState, ErrorState, Page, MeterRow, Section, Segmented, Skeleton, TimeChart } from "../components/ui/index.ts";

const SERIES = [
  { label: "Used", color: 1 as const, fill: true },
  { label: "Total", color: 4 as const },
];
const PROJECTED = [...SERIES, { label: "Forecast", color: 2 as const, dash: true }];
/** Timeframes long enough for a projection, and how far it runs (share of the shown span). */
const PROJECT: Partial<Record<RrdTimeframe, number>> = { week: 0.5, month: 0.5, year: 0.25 };

const dateFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

function ForecastCard({ f, loading }: { f: StorageForecast | undefined; loading: boolean }) {
  if (!f && loading) return <Skeleton className="h-[76px] rounded-card" />;
  const level = forecastLevel(f);
  const tone = level === "crit" ? "text-err" : level === "warn" ? "text-warn" : "text-fg";
  const when =
    f?.trend === "growing" && f.full100At !== null && (f.daysTo100 ?? 0) > 0
      ? `Full around ${dateFmt.format(f.full100At * 1000)}`
      : f?.trend === "steady"
        ? "Not filling up"
        : undefined;
  const basis =
    f && f.trend !== "unknown"
      ? `trend of the last ${Math.max(1, Math.round(Math.min(f.spanDays, 30)))} days, updated hourly`
      : "The forecast needs about a week of usage history";
  return (
    <Card>
      <div className={`flex items-start gap-2 text-15 font-semibold leading-snug ${tone}`}>
        {level === "normal" ? (
          <TrendingUp size={18} className="mt-0.5 shrink-0 text-fg-2" aria-hidden />
        ) : (
          <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-label={level === "crit" ? "critical" : "warning"} />
        )}
        <span className="num">{forecastSentence(f)}</span>
      </div>
      <p className="num mt-1 pl-[26px] text-13 leading-snug text-fg-2">{[when, basis].filter(Boolean).join(" · ")}</p>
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
          <TimeChart
            label={`Used and total space of ${storage}, ${long}${chart.projected ? ", with the forecast" : ""}`}
            x={chart.x}
            y={chart.y}
            series={chart.projected ? PROJECTED : SERIES}
            format={(v) => formatBytes(v)}
            yUnit="bytes"
            height={150}
          />
        )}
      </Card>
    </Section>
  );
}

export default function StorageDetail() {
  const { storage = "" } = useParams();
  const node = useNodeName();
  const list = useNodeStorages(node);
  const st = list.data?.find((s) => s.storage === storage);
  const offline = !!st && (st.enabled === 0 || st.active === 0);
  const me = useSession();
  const [downloading, setDownloading] = useState(false);
  const downloadable = st && !offline ? downloadContents(st) : [];
  const block = mutationBlock(me);
  const forecasts = useStorageForecasts();
  const forecast = findForecast(forecasts.data, node, storage);

  return (
    <Page desk back="/storage" title={storage || "Storage"} subtitle={st ? `${st.type ?? "storage"} on ${node}` : undefined}>
      {!list.data ? (
        list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} retrying={list.isFetching} />
        ) : (
          <Skeleton className="mb-5 h-[118px] rounded-card" />
        )
      ) : !st ? (
        <EmptyState
          icon={<HardDrive size={22} aria-hidden />}
          title="No such storage"
          description={`${node} has no storage called "${storage}".`}
        />
      ) : (
        <div className="desk:grid desk:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] desk:items-start desk:gap-x-6">
          <div>
            <Section>
              <Card>
                <MeterRow
                  label="Usage"
                  value={offline ? undefined : (st.used_fraction ?? ratio(st.used, st.total))}
                  detail={offline ? "No usage data" : formatBytesPair(st.used, st.total)}
                  detailRight={offline ? undefined : `${formatBytes(st.avail)} free`}
                />
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <StorageState st={st} />
                  <ContentTags content={st.content} />
                </div>
              </Card>
              {downloadable.length > 0 && (
                <div className="mt-3 flex flex-col gap-2">
                  <Button full icon={<Download size={18} aria-hidden />} disabled={!!block} onClick={() => setDownloading(true)}>
                    Download from URL
                  </Button>
                  {downloadable.includes("vztmpl") && (
                    <Button full icon={<PackageOpen size={18} aria-hidden />} to={`/storage/library/templates?storage=${encodeURIComponent(st.storage)}`}>
                      CT templates
                    </Button>
                  )}
                  {block && <p className="text-13 leading-snug text-fg-2">{block}</p>}
                </div>
              )}
            </Section>
            {node && (
              <>
                <StorageBackups storage={storage} content={st.content} />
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
            <div>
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
      <DockSpacer />
    </Page>
  );
}
