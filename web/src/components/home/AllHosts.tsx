import { ChevronRight, CircleAlert, CircleCheck, HardDrive, RotateCw, TrendingUp, TriangleAlert } from "lucide-react";
import { memo } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { cx } from "../../lib/cx.ts";
import { formatPercent, ratio } from "../../lib/format.ts";
import { hostCardViews, needsAttention, setHomeView, useOverview, type HostCardView, type Overview, type Usage } from "../../lib/overview.ts";
import { switchHost } from "../../lib/switch-host.ts";
import { WakeHostButton } from "../WakeHostButton.tsx";
import { Card, EmptyState, ErrorState, ListRow, Meter, Section, Skeleton, StatusBadge, StatusDot, type CardTone } from "../ui/index.ts";

function Gauge({ label, value, detail }: { label: string; value: number | undefined; detail?: string }) {
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-1">
        <span className="text-2xs font-medium uppercase tracking-[0.06em] text-fg-2">{label}</span>
        <span className="num text-13 font-semibold">{formatPercent(value, 0)}</span>
      </div>
      <Meter value={value} label={label} className="mt-1" />
      {detail && <span className="num mt-1 block truncate text-2xs text-fg-3">{detail}</span>}
    </div>
  );
}

const usage = (u: Usage | null) => (u ? ratio(u.used, u.total) : undefined);

/** Opens one host's Home: pushes /?view=host so Back returns straight to All hosts. */
function openHost(id: string, navigate: ReturnType<typeof useNavigate>): void {
  setHomeView("host");
  switchHost(id);
  void navigate("/?view=host");
  window.scrollTo({ top: 0 });
}

/** "local-lvm full in ~9 d": the host's storage that fills up first, under 60 days away. */
function SoonestFull({ f }: { f: Extract<HostCardView, { ok: true }>["soonestFull"] }) {
  if (!f) return null;
  return (
    <span className={`mt-1.5 flex min-w-0 items-center gap-1 text-13 ${f.level === "crit" ? "text-err" : f.level === "warn" ? "text-warn" : "text-fg-2"}`}>
      <TrendingUp size={13} className="shrink-0" aria-hidden />
      <span className="truncate">{f.storage}</span>
      <span className="num shrink-0">{f.hint}</span>
    </span>
  );
}

const CARD_HOVER: Record<CardTone, string> = {
  default: "hover:border-line-strong",
  warn: "hover:border-warn/60",
  err: "hover:border-err/60",
  ok: "hover:border-ok/60",
  accent: "hover:border-accent/60",
};

function hostCardTone(h: HostCardView): CardTone {
  if (!h.ok) return "err";
  if ((h.alerts?.critical ?? 0) > 0) return "err";
  if ((h.alerts?.open ?? 0) > 0 || h.rebootRequired || h.storages.length > 0 || h.soonestFull?.level === "warn" || h.soonestFull?.level === "crit") {
    return "warn";
  }
  return "default";
}

/** Splits raw backend connection errors into a plain headline and the technical detail below. */
function describeHostError(error: string): { headline: string; detail?: string } {
  const raw = error.trim();
  if (!raw) return { headline: "Host is not answering" };
  let headline = "Host is not answering";
  if (/ETIMEDOUT|timed out|timeout|aborted/i.test(raw)) headline = "Connection timed out";
  else if (/ECONNREFUSED|refused/i.test(raw)) headline = "Connection refused";
  else if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) headline = "Host address could not be resolved";
  else if (/EHOSTUNREACH|ENETUNREACH/i.test(raw)) headline = "Host is unreachable on the network";
  else if (/ECONNRESET|socket hang up/i.test(raw)) headline = "Connection was interrupted";
  else if (/CERT|TLS|SSL|certificate|UNABLE_TO_VERIFY/i.test(raw)) headline = "TLS certificate error";
  else if (/401|403|unauth|permission|token/i.test(raw)) headline = "Authentication failed";
  return raw === headline ? { headline } : { headline, detail: raw };
}

/** Memoised on the card's own view: React Query keeps a host's view object while nothing the
 *  card draws changed, so a quiet host re-renders nothing on a poll. */
const HostCard = memo(function HostCard({ h }: { h: HostCardView }) {
  const navigate = useNavigate();
  const top = h.alerts?.items[0];
  const open = h.alerts?.open ?? 0;
  const tone = hostCardTone(h);
  const errInfo = h.ok ? undefined : describeHostError(h.error);
  return (
    <Card
      tone={tone}
      pad="none"
      className={cx("divide-y-0 transition-[transform,border-color] duration-150 pressable-tile", CARD_HOVER[tone])}
    >
      <button
        type="button"
        onClick={() => openHost(h.id, navigate)}
        aria-label={`${h.name}: ${h.ok ? "reachable" : "down"}. Open this host`}
        className="group pressable block w-full px-4 py-3 text-left"
      >
        <span className="flex items-center gap-2">
          <StatusDot tone={h.ok ? "ok" : "err"} status={h.ok ? "reachable" : "down"} />
          <span className="min-w-0 flex-1 truncate text-15 font-semibold">{h.name}</span>
          {h.ok ? (
            <span className="num shrink-0 text-xs text-fg-2">
              {h.nodes && h.nodes.total > 1
                ? `${h.nodes.online < h.nodes.total ? `${h.nodes.online}/${h.nodes.total}` : h.nodes.total} nodes · `
                : h.node && h.node !== h.name
                  ? `${h.node} · `
                  : ""}
              up {h.uptime}
            </span>
          ) : (
            <StatusBadge tone="err" label="down" />
          )}
          <ChevronRight size={16} className="-mr-1 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
        </span>

        {h.ok ? (
          <>
            <span className="mt-3 grid grid-cols-3 gap-3">
              <Gauge label="CPU" value={h.cpu ?? undefined} />
              <Gauge label="Memory" value={usage(h.mem)} />
              <Gauge label="Root" value={usage(h.rootfs)} />
            </span>
            <span className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-13">
              <span className="num">
                <span className="font-semibold">{h.guests.running}</span>
                <span className="text-fg-2"> / {h.guests.total} guests running</span>
              </span>
              {h.rebootRequired && (
                <span className="flex items-center gap-1 text-warn">
                  <RotateCw size={13} aria-hidden />
                  reboot required
                </span>
              )}
            </span>
            {h.storages.length > 0 && (
              <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-13 text-warn">
                {h.storages.map((st) => (
                  <span key={`${st.node}/${st.storage}`} className="flex items-center gap-1">
                    <HardDrive size={13} aria-hidden />
                    <span className="truncate">{st.storage}</span>
                    <span className="num">{formatPercent(st.used / st.total, 0)}</span>
                  </span>
                ))}
              </span>
            )}
            <SoonestFull f={h.soonestFull} />
          </>
        ) : (
          <span className="mt-2 block">
            <span className="block text-13 font-medium leading-snug text-err">{errInfo?.headline}</span>
            {errInfo?.detail && (
              <span className="mt-0.5 block break-words font-mono text-xs leading-snug text-fg-3">{errInfo.detail}</span>
            )}
          </span>
        )}

        <span className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-13">
          {h.alerts === null ? (
            <span className="text-fg-3">Alerts are off</span>
          ) : open === 0 ? (
            <>
              <CircleCheck size={14} className="shrink-0 text-ok" aria-hidden />
              <span className="text-fg-2">No open alerts</span>
            </>
          ) : (
            <>
              {top?.severity === "critical" ? (
                <CircleAlert size={14} className="shrink-0 text-err" aria-label="critical" />
              ) : (
                <TriangleAlert size={14} className="shrink-0 text-warn" aria-label="warning" />
              )}
              <span className="num shrink-0 font-semibold">{open}</span>
              <span className="min-w-0 truncate text-fg-2">{top ? `· ${top.title}` : open === 1 ? "alert" : "alerts"}</span>
            </>
          )}
        </span>
      </button>
      {!h.ok && h.wol && (
        <div className="px-4 pb-3">
          <WakeHostButton hostId={h.id} size="sm" full />
        </div>
      )}
    </Card>
  );
});

export function HostCards() {
  // One view per host, structurally shared: the card of a host whose drawn values did not
  // move keeps its props and skips the render (see hostCardView).
  const q = useOverview({ select: hostCardViews });
  if (!q.data && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <Section title="Hosts">
      <div className="grid gap-2.5 sm:max-desk:grid-cols-2 desk:grid-cols-3">
        {q.data
          ? q.data.map((h) => <HostCard key={h.id} h={h} />)
          : [0, 1, 2].map((i) => <Skeleton key={i} className="h-[168px] rounded-card" />)}
      </div>
    </Section>
  );
}

export function NeedsAttention() {
  const navigate = useNavigate();
  // The rows themselves: a poll that only moves gauges or guest usage leaves them equal, and
  // React Query then keeps the previous array, so the section does not render.
  const items = useOverview({ select: needsAttention }).data;
  if (!items) return null;
  return (
    <Section title="Needs attention">
      {items.length === 0 ? (
        <Card>
          <EmptyState icon={<CircleCheck size={22} />} title="All clear" description="No open alerts and no stopped start-at-boot guests on any host." />
        </Card>
      ) : (
        <Card pad="none">
          {items.map((i) => (
            <ListRow
              key={i.key}
              leading={<StatusDot tone={i.severity === "critical" ? "err" : "warn"} status={i.severity} />}
              title={i.title}
              subtitle={i.kind === "stopped" ? `${i.hostName} · start at boot is on` : i.hostName}
              chevron
              onClick={() => openAlertUrl(i.url, (path) => void navigate(path))}
            />
          ))}
        </Card>
      )}
    </Section>
  );
}

/** "3 hosts · 1 down" for the page subtitle. */
export function hostsLine(overview: Overview | undefined): string {
  if (!overview) return "Checking hosts…";
  const down = overview.hosts.filter((h) => !h.ok).length;
  return `${overview.hosts.length} hosts · ${down ? `${down} down` : "all reachable"}`;
}
