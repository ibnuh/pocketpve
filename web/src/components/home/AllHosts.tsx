import { ChevronRight, CircleAlert, CircleCheck, CircleDashed, HardDrive, RotateCw, TrendingUp, TriangleAlert } from "lucide-react";
import { memo, useId } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { cx } from "../../lib/cx.ts";
import { DASH, formatPercent, formatRelative, ratio } from "../../lib/format.ts";
import { hostCardViews, needsAttention, setHomeView, stoppedUnchecked, useOverview, type AttentionItem, type HostCardView, type Usage } from "../../lib/overview.ts";
import { useNow } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import { useSession } from "../../lib/queries.ts";
import { switchHost } from "../../lib/switch-host.ts";
import { warmHost } from "../../lib/warm-host.ts";
import { WakeHostButton } from "../WakeHostButton.tsx";
import { Card, DataTable, EmptyState, ErrorState, Gap, ListRow, Meta, Meter, Section, Skeleton, StatusDot, usageLevel } from "../ui/index.ts";

function Gauge({ label, value }: { label: string; value: number | undefined }) {
  const level = usageLevel(value);
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-1">
        <span className="text-xs text-fg-2">{label}</span>
        <span className={cx("num flex items-center gap-1 text-13 font-semibold", level === "crit" ? "text-err" : level === "warn" && "text-warn")}>
          {level !== "normal" && <TriangleAlert size={12} aria-label={level === "crit" ? "critical" : "warning"} />}
          {formatPercent(value, 0)}
        </span>
      </div>
      <Meter value={value} label={label} className="mt-1" />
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
  // Nodes of a cluster have storages of the same name.
  const forecast = f ? `${f.node}/${f.storage}` : undefined;
  return (
    <>
      {full.map((st) => (
        <span key={st.key} className="mt-1.5 flex min-w-0 items-center gap-1 text-13 text-warn">
          <HardDrive size={13} className="shrink-0" aria-hidden />
          <span className="truncate">{st.name}</span>
          <span className="num shrink-0">
            {st.pct}
            {f && st.key === forecast ? <><Gap />{f.hint}</> : null}
          </span>
        </span>
      ))}
      {f && !full.some((st) => st.key === forecast) && (
        <span className={cx("mt-1.5 flex min-w-0 items-center gap-1 text-13", f.level === "crit" ? "text-err" : f.level === "warn" ? "text-warn" : "text-fg-2")}>
          <TrendingUp size={13} className="shrink-0" aria-hidden />
          <span className="truncate">{full.some((st) => st.name === f.storage) ? `${f.storage} on ${f.node}` : f.storage}</span>
          <span className="num shrink-0">{f.hint}</span>
        </span>
      )}
    </>
  );
}

/** Red only for a host to act on now: down, or with a critical alert. The alerts themselves are
 *  in "Needs attention", on the same page. */
const needsTint = (h: HostCardView) => !h.ok || (h.alerts?.critical ?? 0) > 0;

/** Splits raw backend connection errors into a plain headline and the technical detail below. */
function describeHostError(error: string): { headline: string; detail?: string } {
  const raw = error.trim();
  if (!raw || raw === "Proxmox did not answer in time") return { headline: "Host is not answering" };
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
  const tinted = needsTint(h);
  const errInfo = h.ok ? undefined : describeHostError(h.error);
  return (
    <Card
      tone={tinted ? "err" : "default"}
      pad="none"
      className={cx("flex flex-col divide-y-0 transition-[transform,border-color] duration-150 pressable-tile", tinted ? "hover:border-err/60" : "hover:border-line-strong")}
    >
      <button
        type="button"
        onPointerDown={() => void warmHost(h.id)}
        onClick={() => openHost(h.id, navigate)}
        aria-label={`${h.name}: ${h.ok ? "reachable" : "down"}. Open this host`}
        aria-describedby={bodyId}
        className="group pressable flex w-full grow flex-col px-4 py-3 text-left"
      >
        <span className="flex items-center gap-2">
          <StatusDot tone={h.ok ? "ok" : "err"} status={h.ok ? "reachable" : "down"} />
          <span className="min-w-0 flex-1 truncate text-15 font-semibold">{h.name}</span>
          {h.ok && (
            <span className="num shrink-0 text-xs text-fg-2">
              {h.nodes && h.nodes.total > 1
                ? <>{h.nodes.online < h.nodes.total ? `${h.nodes.online}/${h.nodes.total}` : h.nodes.total} nodes<Gap /></>
                : h.node && h.node !== h.name
                  ? <>{h.node}<Gap /></>
                  : null}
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
                <span className="text-fg-2"> of {h.guests.total} guests running</span>
              </span>
              {!!h.alerts?.critical && (
                // The red of the card, in words.
                <span className="flex items-center gap-1 text-err">
                  <CircleAlert size={13} aria-hidden />
                  <span className="num">{h.alerts.critical}</span> critical {h.alerts.critical === 1 ? "alert" : "alerts"}
                </span>
              )}
              {h.rebootRequired && !h.alerts?.items.some((a) => a.rule === "rebootRequired") && (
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
  // The desktop grid stretches its cards, so the placeholder has to have as many.
  const hosts = useSession()?.hosts?.length || 3;
  const desk = useDesk();
  if (!q.data && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  // The page is already titled "All hosts": the heading is for screen readers only.
  return (
    <section className="mb-5">
      <h2 className="sr-only">Hosts</h2>
      <div className="grid gap-2.5 sm:max-desk:grid-cols-2 desk:grid-cols-[repeat(auto-fit,minmax(17rem,1fr))]">
        {q.data
          ? q.data.map((h) => <HostCard key={h.id} h={h} />)
          : Array.from({ length: desk ? hosts : 3 }, (_, i) => <Skeleton key={i} className="h-[128px] rounded-card" />)}
      </div>
    </section>
  );
}

/** The host, unless the title starts with it, and the age. */
const attentionMeta = (i: AttentionItem, now: number) => <Meta items={[(!i.namesHost || !i.since) && i.hostName, i.since && formatRelative(i.since, now)]} />;

/** One line per problem, the host and the age in columns of their own. */
function AttentionTable({ items, now, onOpen }: { items: AttentionItem[]; now: number; onOpen: (i: AttentionItem) => void }) {
  return (
    <DataTable
      label="Needs attention"
      rows={items}
      rowKey={(i) => i.key}
      onOpen={onOpen}
      columns={[
        {
          key: "problem",
          label: "Problem",
          sort: (i) => i.title,
          render: (i) => (
            <span className="flex items-center gap-2.5">
              <StatusDot tone={i.severity === "critical" ? "err" : "warn"} status={i.severity} />
              <span className="truncate">{i.title}</span>
            </span>
          ),
        },
        { key: "host", label: "Host", className: "w-48", sort: (i) => i.hostName, render: (i) => i.hostName },
        // Negative, so that the first click puts the oldest on top.
        { key: "age", label: "Age", className: "w-40", sort: (i) => (i.since ? -i.since : undefined), render: (i) => <span className="num">{i.since ? formatRelative(i.since, now) : DASH}</span> },
      ]}
    />
  );
}

export function NeedsAttention() {
  const navigate = useNavigate();
  const desk = useDesk();
  const open = (i: AttentionItem) => openAlertUrl(i.url, (path) => void navigate(path));
  // The rows themselves: a poll that only moves gauges or guest usage leaves them equal, and
  // React Query then keeps the previous array, so the section does not render.
  const items = useOverview({ select: needsAttention }).data;
  const unchecked = useOverview({ select: stoppedUnchecked }).data;
  const now = useNow(60_000);
  if (!items) return null;
  return (
    <Section title="Needs attention">
      {items.length === 0 ? (
        <Card>
          {unchecked ? (
            <EmptyState icon={<CircleDashed size={22} />} title="Stopped guests not checked yet" />
          ) : (
            <EmptyState icon={<CircleCheck size={22} />} title="Nothing needs attention" />
          )}
        </Card>
      ) : desk ? (
        <AttentionTable items={items} now={now} onOpen={open} />
      ) : (
        <Card pad="none">
          {items.map((i) => (
            <ListRow
              key={i.key}
              leading={<StatusDot tone={i.severity === "critical" ? "err" : "warn"} status={i.severity} />}
              title={i.title}
              subtitle={<span className="num">{attentionMeta(i, now)}</span>}
              chevron
              onClick={() => open(i)}
            />
          ))}
        </Card>
      )}
    </Section>
  );
}
