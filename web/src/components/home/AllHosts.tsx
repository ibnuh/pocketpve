import { ChevronRight, CircleAlert, CircleCheck, HardDrive, RotateCw, TrendingUp, TriangleAlert } from "lucide-react";
import { memo, useId } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { cx } from "../../lib/cx.ts";
import { formatPercent, formatRelative, ratio } from "../../lib/format.ts";
import { alertTitle, hostCardViews, needsAttention, setHomeView, useOverview, type AttentionItem, type HostCardView, type Usage } from "../../lib/overview.ts";
import { useNow } from "../../lib/hooks.ts";
import { switchHost } from "../../lib/switch-host.ts";
import { warmHost } from "../../lib/warm-host.ts";
import { WakeHostButton } from "../WakeHostButton.tsx";
import { Card, EmptyState, ErrorState, ListRow, Meter, Section, Skeleton, StatusDot } from "../ui/index.ts";

function Gauge({ label, value, detail }: { label: string; value: number | undefined; detail?: string }) {
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-1">
        <span className="text-xs text-fg-2">{label}</span>
        <span className="num text-13 font-semibold">{formatPercent(value, 0)}</span>
      </div>
      <Meter value={value} label={label} className="mt-1" />
      {detail && <span className="num mt-1 block truncate text-2xs text-fg-3">{detail}</span>}
    </div>
  );
}

const usage = (u: Usage | null) => (u ? ratio(u.used, u.total) : undefined);

/** Opens one host's Home: pushes /?view=host so Back returns straight to All hosts. In one
 *  paint with the switch, so the sidebar does not name the host before its screen is there. */
function openHost(id: string, navigate: ReturnType<typeof useNavigate>): void {
  setHomeView("host");
  switchHost(id);
  void navigate("/?view=host", { flushSync: true });
  window.scrollTo({ top: 0 });
}

type UpView = Extract<HostCardView, { ok: true }>;

/** One line per storage to look at: nearly full now, or "local-lvm full in ~9 d" (the one that
 *  fills up first, under 60 days away). One storage that is both gets one line. */
function StorageLines({ h }: { h: UpView }) {
  const f = h.soonestFull;
  const full = h.storages.map((st) => ({ key: `${st.node}/${st.storage}`, name: st.storage, pct: formatPercent(st.used / st.total, 0) }));
  return (
    <>
      {full.map((st) => (
        <span key={st.key} className="mt-1.5 flex min-w-0 items-center gap-1 text-13 text-warn">
          <HardDrive size={13} className="shrink-0" aria-hidden />
          <span className="truncate">{st.name}</span>
          <span className="num shrink-0">
            {st.pct}
            {f?.storage === st.name ? ` · ${f.hint}` : ""}
          </span>
        </span>
      ))}
      {f && !full.some((st) => st.name === f.storage) && (
        <span className={cx("mt-1.5 flex min-w-0 items-center gap-1 text-13", f.level === "crit" ? "text-err" : f.level === "warn" ? "text-warn" : "text-fg-2")}>
          <TrendingUp size={13} className="shrink-0" aria-hidden />
          <span className="truncate">{f.storage}</span>
          <span className="num shrink-0">{f.hint}</span>
        </span>
      )}
    </>
  );
}

/** Red only for a host to act on now: down, or with a critical alert. A warning has its own
 *  line on the card. */
const needsTint = (h: HostCardView) => !h.ok || (h.alerts?.critical ?? 0) > 0;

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
  const bodyId = useId();
  // A down host's card already says it does not answer: list only what else is open.
  const items = h.alerts?.items.filter((a) => h.ok || a.rule !== "unreachable") ?? [];
  const top = items[0];
  const open = (h.alerts?.open ?? 0) - ((h.alerts?.items.length ?? 0) - items.length);
  const showAlerts = h.ok || open > 0;
  const tinted = needsTint(h);
  const errInfo = h.ok ? undefined : describeHostError(h.error);
  return (
    <Card
      tone={tinted ? "err" : "default"}
      pad="none"
      className={cx("divide-y-0 transition-[transform,border-color] duration-150 pressable-tile", tinted ? "hover:border-err/60" : "hover:border-line-strong")}
    >
      <button
        type="button"
        onPointerDown={() => void warmHost(h.id)}
        onClick={() => openHost(h.id, navigate)}
        aria-label={`${h.name}: ${h.ok ? "reachable" : "down"}. Open this host`}
        aria-describedby={bodyId}
        className="group pressable block w-full px-4 py-3 text-left"
      >
        <span className="flex items-center gap-2">
          <StatusDot tone={h.ok ? "ok" : "err"} status={h.ok ? "reachable" : "down"} />
          <span className="min-w-0 flex-1 truncate text-15 font-semibold">{h.name}</span>
          {h.ok && (
            <span className="num shrink-0 text-xs text-fg-2">
              {h.nodes && h.nodes.total > 1
                ? `${h.nodes.online < h.nodes.total ? `${h.nodes.online}/${h.nodes.total}` : h.nodes.total} nodes · `
                : h.node && h.node !== h.name
                  ? `${h.node} · `
                  : ""}
              up {h.uptime}
            </span>
          )}
          <ChevronRight size={16} className="-mr-1 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
        </span>

        <span id={bodyId} className="block">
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
              {h.rebootRequired && top?.rule !== "rebootRequired" && (
                <span className="flex items-center gap-1 text-warn">
                  <RotateCw size={13} aria-hidden />
                  reboot required
                </span>
              )}
            </span>
            <StorageLines h={h} />
          </>
        ) : (
          <span className="mt-2 block">
            <span className="block text-13 font-medium leading-snug text-err">{errInfo?.headline}</span>
            {errInfo?.detail && (
              <span className="mt-0.5 block break-words font-mono text-xs leading-snug text-fg-3">{errInfo.detail}</span>
            )}
          </span>
        )}

        {showAlerts && (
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
              <span className="min-w-0 truncate text-fg-2">{top ? `· ${alertTitle(top, h.name)}` : open === 1 ? "alert" : "alerts"}</span>
            </>
          )}
        </span>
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
  // The page is already titled "All hosts": the heading is for screen readers only.
  return (
    <section className="mb-5">
      <h2 className="sr-only">Hosts</h2>
      <div className="grid gap-2.5 sm:max-desk:grid-cols-2 desk:grid-cols-3">
        {q.data
          ? q.data.map((h) => <HostCard key={h.id} h={h} />)
          : [0, 1, 2].map((i) => <Skeleton key={i} className="h-[168px] rounded-card" />)}
      </div>
    </section>
  );
}

/** The host, unless the title starts with it, and the age. */
const attentionMeta = (i: AttentionItem, now: number): string =>
  [(!i.namesHost || !i.since) && i.hostName, i.since && formatRelative(i.since, now)].filter(Boolean).join(" · ");

export function NeedsAttention() {
  const navigate = useNavigate();
  // The rows themselves: a poll that only moves gauges or guest usage leaves them equal, and
  // React Query then keeps the previous array, so the section does not render.
  const items = useOverview({ select: needsAttention }).data;
  const now = useNow(60_000);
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
              subtitle={<span className="num">{attentionMeta(i, now)}</span>}
              chevron
              onClick={() => openAlertUrl(i.url, (path) => void navigate(path))}
            />
          ))}
        </Card>
      )}
    </Section>
  );
}
