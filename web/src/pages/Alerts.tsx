import { AlarmClock, AlarmClockOff, BellOff, BellRing, Check, CheckCheck, ChevronDown, ChevronLeft, CircleCheck, EllipsisVertical, ExternalLink, OctagonAlert, Settings as SettingsIcon, TriangleAlert, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { SNOOZE_OPTIONS, notAllClear, openAlertUrl, useAlertAction, useAlerts, type Alert, type AlertAction } from "../lib/alerts.ts";
import { errorMessage } from "../lib/api.ts";
import { cx } from "../lib/cx.ts";
import { formatRelative, formatTimeLeft } from "../lib/format.ts";
import { useLongPress, useNow, useLast } from "../lib/hooks.ts";
import { useDesk } from "../lib/media.ts";
import { useSession } from "../lib/queries.ts";
import { rememberCount, rememberedCount } from "../lib/remembered.ts";
import { toast } from "../lib/toast.ts";
import { BottomSheet, Button, Card, Chip, DataTable, EmptyState, ErrorState, Freshness, IconButton, ListRow, Meta, Page, Section, Select, SheetAction, SkeletonRows } from "../components/ui/index.ts";

type SeverityFilter = "all" | "critical" | "warning";

const untilLabel = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** The age of the alert, or what was done with it. The host goes in front of this. */
function timeLine(a: Alert, now: number): string {
  if (a.resolvedAt !== null) {
    const how = a.closedBy === "dismissed" ? "dismissed" : a.closedBy === "muted" ? "muted" : "resolved";
    return `${how} ${formatRelative(a.resolvedAt, now)}`;
  }
  if (a.snoozedUntil !== null && a.snoozedUntil > now) return `snoozed, ${formatTimeLeft(a.snoozedUntil, now)} left`;
  if (a.ackedAt !== null) return `acknowledged ${formatRelative(a.ackedAt, now)}`;
  return formatRelative(a.firstSeen, now);
}

/** Severity by shape (octagon, triangle, check), coloured only while it needs attention. */
function SeverityIcon({ alert, open, quiet }: { alert: Alert; open: boolean; quiet: boolean }) {
  const Icon = !open ? CircleCheck : alert.severity === "critical" ? OctagonAlert : TriangleAlert;
  const colour = !open || quiet ? "text-fg-3" : alert.severity === "critical" ? "text-err" : "text-warn";
  return <Icon size={16} className={cx("mt-0.5 shrink-0", colour)} role="img" aria-label={open ? alert.severity : "resolved"} />;
}

const DONE: Record<AlertAction["type"], string> = {
  ack: "Acknowledged",
  unack: "Moved back to Open",
  snooze: "Snoozed",
  unsnooze: "Snooze ended",
  dismiss: "Dismissed",
  mute: "Muted",
};

function undoActionFor(action: AlertAction): AlertAction | undefined {
  if (action.type === "ack") return { type: "unack" };
  if (action.type === "snooze") return { type: "unsnooze" };
  if (action.type === "unack") return { type: "ack" };
  return undefined;
}

function useRunAlertAction() {
  // mutateAsync: callbacks given to `mutate` only run for the latest of two calls.
  const { mutateAsync } = useAlertAction();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const run = useCallback(
    (alert: Alert, action: AlertAction, detail?: string) => {
      const failed = (title: string) => (e: unknown) => toast(title, { tone: "error", detail: errorMessage(e) });
      const undo = undoActionFor(action);
      const revert = undo
        ? () => void mutateAsync({ alert, action: undo }).then(() => toast(DONE[undo.type], { tone: "ok" }), failed("Could not undo"))
        : undefined;
      setBusy((ids) => new Set(ids).add(alert.id));
      void mutateAsync({ alert, action })
        .then(
          () =>
            toast(DONE[action.type], {
              tone: "ok",
              ...(detail ? { detail } : {}),
              ...(revert ? { action: { label: "Undo", onClick: revert } } : {}),
            }),
          failed(`Could not ${action.type === "unack" ? "move it back" : action.type === "unsnooze" ? "end the snooze" : action.type}`),
        )
        .finally(() => setBusy((ids) => new Set([...ids].filter((id) => id !== alert.id))));
    },
    [mutateAsync],
  );
  return { run, busy };
}

function QuickPill({
  label,
  ariaLabel,
  disabled,
  onClick,
}: {
  label: string;
  ariaLabel: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="pressable tap-area inline-flex h-8 min-w-11 shrink-0 items-center justify-center rounded-full border border-line bg-surface-2 px-2 text-xs font-medium text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg disabled:opacity-45"
    >
      {label}
    </button>
  );
}

function AlertRow({
  alert,
  now,
  multiHost,
  showHost,
  busy,
  onMenu,
  onQuickAction,
}: {
  alert: Alert;
  now: number;
  /** Buttons are named with their host, so two alike stay apart. */
  multiHost: boolean;
  /** The list mixes hosts: the row says which one. */
  showHost: boolean;
  busy?: boolean;
  onMenu?: (a: Alert) => void;
  onQuickAction?: (a: Alert, action: AlertAction, detail?: string) => void;
}) {
  const navigate = useNavigate();
  const open = alert.resolvedAt === null;
  const quiet = alert.ackedAt !== null || (alert.snoozedUntil !== null && alert.snoozedUntil > now);
  const isActiveOpen = open && !quiet;
  const longPress = useLongPress(() => onMenu?.(alert));
  const name = multiHost ? `${alert.hostName}: ${alert.title}` : alert.title;

  const quickPills =
    isActiveOpen && onQuickAction ? (
      <>
        <QuickPill
          label="Ack"
          ariaLabel={`Acknowledge ${name}`}
          disabled={busy}
          onClick={() => onQuickAction(alert, { type: "ack" }, "It stays listed until it resolves.")}
        />
        <QuickPill
          label="Snooze 1h"
          ariaLabel={`Snooze ${name} for 1 hour`}
          disabled={busy}
          onClick={() => onQuickAction(alert, { type: "snooze", duration: "1h" }, "For 1 hour")}
        />
        {alert.event && (
          <QuickPill
            label="Dismiss"
            ariaLabel={`Dismiss ${name}`}
            disabled={busy}
            onClick={() => onQuickAction(alert, { type: "dismiss" })}
          />
        )}
      </>
    ) : null;

  const meta = (
    <span className="num text-xs text-fg-3"><Meta items={[showHost && alert.hostName, timeLine(alert, now)]} /></span>
  );

  const row = (
    <ListRow
      align="start"
      leading={<SeverityIcon alert={alert} open={open} quiet={quiet} />}
      title={<span className="line-clamp-2 whitespace-normal">{alert.title}</span>}
      subtitle={
        <>
          <span className="block whitespace-normal [overflow-wrap:anywhere]">{alert.body}</span>
          {/* On a phone the age shares the line with the quick actions, below the row. */}
          <span className={cx("mt-0.5 block", quickPills && "max-sm:hidden")}>{meta}</span>
        </>
      }
      chevron={!onMenu}
      onClick={() => openAlertUrl(alert.url, (path) => void navigate(path))}
      {...(onMenu
        ? {
            pressProps: longPress,
            action: (
              <div className="flex items-center gap-1.5">
                {quickPills && <div className="hidden items-center gap-1.5 sm:flex">{quickPills}</div>}
                <IconButton
                  className="relative z-10"
                  label={`Actions for ${name}`}
                  icon={<EllipsisVertical size={20} />}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMenu(alert);
                  }}
                />
              </div>
            ),
          }
        : {})}
    />
  );

  if (!quickPills) return row;

  return (
    <div>
      {row}
      {/* Indented to the text above: gutter, 16 px icon, 12 px gap. gap-y keeps wrapped hit areas apart. */}
      <div className="-mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-3 pb-2.5 pl-[calc(var(--spacing-gutter)+28px)] pr-gutter sm:hidden">
        {meta}
        {/* One group: when it does not fit beside the age, the buttons move down together. */}
        <div className="ml-auto flex items-center gap-1">{quickPills}</div>
      </div>
    </div>
  );
}

/** One group of alerts at `desk:`: a line each, with the usual answers at its end. The tables of
 *  the page have the same columns, so that they line up. */
function AlertTable({
  label,
  alerts,
  now,
  multiHost,
  showHost,
  busy,
  onMenu,
  onRun,
}: {
  label: string;
  /** undefined: still loading. */
  alerts: Alert[] | undefined;
  now: number;
  multiHost: boolean;
  showHost: boolean;
  busy?: (a: Alert) => boolean;
  onMenu?: (a: Alert) => void;
  onRun?: (a: Alert, action: AlertAction, detail?: string) => void;
}) {
  const navigate = useNavigate();
  const isOpen = (a: Alert) => a.resolvedAt === null;
  const isQuiet = (a: Alert) => a.ackedAt !== null || (a.snoozedUntil !== null && a.snoozedUntil > now);
  const button = (a: Alert, label: string, icon: ReactNode, onClick: () => void) => (
    <IconButton className="size-8" label={label} icon={icon} disabled={busy?.(a)} onClick={onClick} />
  );
  return (
    <DataTable
      label={label}
      rows={alerts}
      skeleton={4}
      rowKey={(a) => a.id}
      onOpen={(a) => openAlertUrl(a.url, (path) => void navigate(path))}
      {...(onMenu ? { onMenu } : {})}
      columns={[
        {
          key: "problem",
          label: "Problem",
          className: "w-[30%]",
          sort: (a) => a.title,
          render: (a) => (
            <span className="flex items-start gap-2">
              <SeverityIcon alert={a} open={isOpen(a)} quiet={isQuiet(a)} />
              <span className="truncate" title={a.title}>{a.title}</span>
            </span>
          ),
        },
        { key: "detail", label: "Detail", render: (a) => <span title={a.body}>{a.body}</span> },
        ...(showHost ? [{ key: "host", label: "Host", className: "w-20", sort: (a: Alert) => a.hostName, render: (a: Alert) => a.hostName }] : []),
        { key: "since", label: "Since", className: "num w-48", sort: (a) => a.resolvedAt ?? a.firstSeen, render: (a) => <span title={timeLine(a, now)}>{timeLine(a, now)}</span> },
      ]}
      actionsClass="w-40"
      actions={(a) => {
        if (!onMenu || !onRun) return null;
        const name = multiHost ? `${a.hostName}: ${a.title}` : a.title;
        const snoozed = a.snoozedUntil !== null && a.snoozedUntil > now;
        return (
          <>
            {a.ackedAt !== null
              ? button(a, `Move ${name} back to Open`, <Undo2 size={16} />, () => onRun(a, { type: "unack" }))
              : button(a, `Acknowledge ${name}`, <Check size={16} />, () => onRun(a, { type: "ack" }, "It stays listed until it resolves."))}
            {snoozed
              ? button(a, `End the snooze of ${name}`, <AlarmClockOff size={16} />, () => onRun(a, { type: "unsnooze" }))
              : button(a, `Snooze ${name} for 1 hour`, <AlarmClock size={16} />, () => onRun(a, { type: "snooze", duration: "1h" }, "For 1 hour"))}
            {/* Only an event can be closed by hand; the room stays, so the buttons line up. */}
            {a.event ? button(a, `Dismiss ${name}`, <X size={16} />, () => onRun(a, { type: "dismiss" })) : <span className="size-8" aria-hidden />}
            <IconButton className="size-8" label={`Actions for ${name}`} icon={<EllipsisVertical size={16} />} onClick={() => onMenu(a)} />
          </>
        );
      }}
    />
  );
}

const COLLAPSE_KEY = "pp.alerts.collapsed";
function readCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

/** A Section whose header folds the list away; the choice is remembered on this device. */
function Group({ id, title, count, hint, bare, children }: { id: string; title: string; count: number; hint?: string; /** The children bring their own card. */ bare?: boolean; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed()[id] === true);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify({ ...readCollapsed(), [id]: next }));
    } catch {
      // Private mode: it just is not remembered.
    }
  };
  const bodyId = `alerts-group-${id}`;
  return (
    <section className="mb-5">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        className="pressable -mt-2 mb-0.5 flex min-h-touch w-full items-center gap-2 rounded-control px-1 text-left"
      >
        <h2 className="text-14 font-semibold text-fg">{title}</h2>
        <span className="num rounded-chip bg-surface-3 px-1.5 text-2xs font-semibold text-fg-2">{count}</span>
        {hint && <span className="num min-w-0 flex-1 truncate text-13 text-fg-3">{hint}</span>}
        <ChevronDown size={18} className={cx("ml-auto shrink-0 text-fg-3 transition-transform duration-150", collapsed && "-rotate-90")} aria-hidden />
      </button>
      <div
        id={bodyId}
        aria-hidden={collapsed}
        className={cx(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
          collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
      >
        <div className="overflow-hidden" {...(collapsed ? { inert: true } : {})}>
          {bare ? children : <Card pad="none">{children}</Card>}
        </div>
      </div>
    </section>
  );
}

/** The row menu: acknowledge, snooze, dismiss, mute, open. */
function AlertActionSheet({
  alert,
  now,
  onClose,
  onRun,
}: {
  alert: Alert | undefined;
  now: number;
  onClose: () => void;
  onRun: (alert: Alert, action: AlertAction, detail?: string) => void;
}) {
  const navigate = useNavigate();
  const [view, setView] = useState<"menu" | "snooze">("menu");
  // Keep rendering the last alert while the sheet animates out.
  const a = useLast(alert);
  if (!a) return null;

  const snoozed = a.snoozedUntil !== null && a.snoozedUntil > now;
  const acked = a.ackedAt !== null;
  const close = () => {
    onClose();
    setTimeout(() => setView("menu"), 200);
  };
  const run = (action: AlertAction, detail?: string) => {
    close();
    onRun(a, action, detail);
  };

  return (
    <BottomSheet
      pad="none"
      desktopMode="menu"
      open={!!alert}
      onClose={close}
      title={view === "snooze" ? "Snooze for" : a.title}
      subtitle={view === "snooze" ? a.title : <Meta items={[a.hostName, a.severity, `opened ${formatRelative(a.firstSeen, now)}`, snoozed ? `snoozed, ${formatTimeLeft(a.snoozedUntil, now)} left` : acked && "acknowledged"]} />}
    >
      {view === "snooze" ? (
        <>
          {SNOOZE_OPTIONS.map((o) => (
            <SheetAction
              key={o.value}
              icon={<AlarmClock size={18} aria-hidden />}
              label={o.label}
              description={`Until ${untilLabel(now + o.ms)}. If it is still open then, it notifies once.`}
              onClick={() => run({ type: "snooze", duration: o.value }, `For ${o.label}`)}
            />
          ))}
          <SheetAction icon={<ChevronLeft size={18} aria-hidden />} label="Back" onClick={() => setView("menu")} />
        </>
      ) : (
        <>
          {acked ? (
            <SheetAction icon={<Undo2 size={18} aria-hidden />} label="Move back to Open" onClick={() => run({ type: "unack" })} />
          ) : (
            <SheetAction
              icon={<Check size={18} aria-hidden />}
              label="Acknowledge"
              description={
                a.severity === "warning"
                  ? "Keep it listed, but stop counting and notifying. It notifies again if it turns critical."
                  : "Keep it listed, but stop counting and notifying."
              }
              onClick={() => run({ type: "ack" }, "It stays listed until it resolves.")}
            />
          )}
          <SheetAction
            icon={<AlarmClock size={18} aria-hidden />}
            label={snoozed ? "Change snooze" : "Snooze"}
            trailing={<ChevronLeft size={18} className="rotate-180 text-fg-3" aria-hidden />}
            onClick={() => setView("snooze")}
          />
          {snoozed && <SheetAction icon={<AlarmClockOff size={18} aria-hidden />} label="End snooze" onClick={() => run({ type: "unsnooze" })} />}
          {a.event && (
            <SheetAction
              icon={<X size={18} aria-hidden />}
              label="Dismiss"
              description="Close it now. A new failure opens a new alert."
              onClick={() => run({ type: "dismiss" })}
            />
          )}
          {a.mutable && (
            <SheetAction
              icon={<BellOff size={18} aria-hidden />}
              label={
                a.rule === "rebootRequired"
                  ? `Mute reboot alerts on ${a.hostName}`
                  : a.rule === "storageForecast"
                    ? `Mute fill forecasts of ${a.subjectLabel ?? "this storage"}`
                    : a.rule === "backupAge"
                      ? `Mute backup age of ${a.subjectLabel ?? "this guest"}`
                      : a.rule === "backupDegraded"
                        ? `Mute backup copies on ${a.subjectLabel ?? "this disk"}`
                        : `Mute ${a.subjectLabel ?? "this subject"}`
              }
              description={`Never alert about it on ${a.hostName} for this rule. Unmute in Settings › Notifications.`}
              onClick={() => run({ type: "mute" }, "Unmute it in Settings › Notifications › Muted.")}
            />
          )}
          <SheetAction
            icon={<ExternalLink size={18} aria-hidden />}
            label="Open details"
            onClick={() => {
              close();
              openAlertUrl(a.url, (path) => void navigate(path));
            }}
          />
        </>
      )}
    </BottomSheet>
  );
}

export default function Alerts() {
  const q = useAlerts();
  // Never behind the data just loaded (an acknowledgement is not "in the future").
  const now = Math.max(useNow(15_000), q.dataUpdatedAt);
  const data = q.data;
  const knownHosts = useSession()?.hosts;
  const multiHost = ((data ?? { hosts: knownHosts }).hosts?.length ?? 1) > 1;
  const [menu, setMenu] = useState<Alert | undefined>();
  const [severity, setSeverity] = useState<SeverityFilter>("all");
  const [host, setHost] = useState<string>("all");
  const [ackingAll, setAckingAll] = useState(false);
  const desk = useDesk();

  const { run: runAction, busy } = useRunAlertAction();
  const bulkAct = useAlertAction();

  const allOpen = data?.open ?? [];
  const allSnoozed = data?.snoozed ?? [];
  const allAcknowledged = data?.acknowledged ?? [];
  const allRecent = data?.recent ?? [];

  const hasAnyAlerts = allOpen.length + allSnoozed.length + allAcknowledged.length + allRecent.length > 0;
  // The filters stand above the list: whether there will be any is remembered, so that they have
  // their place before the alerts are read.
  useEffect(() => {
    if (data) rememberCount("alertFilters", hasAnyAlerts ? 1 : 0);
  }, [data, hasAnyAlerts]);
  const showFilters = data ? hasAnyAlerts : !q.isError && rememberedCount("alertFilters", 1) > 0;
  const activeHost = multiHost && host !== "all" && (data?.hosts ?? []).some((h) => h.id === host) ? host : "all";
  const isFiltered = severity !== "all" || activeHost !== "all";

  const { byHostAll, critCount, warnCount, open, snoozed, acknowledged, recent } = useMemo(() => {
    const matchHost = (a: Alert) => activeHost === "all" || a.host === activeHost;
    const matchAll = (a: Alert) => matchHost(a) && (severity === "all" || a.severity === severity);
    const hostOpen = allOpen.filter(matchHost);
    const hostSnoozed = allSnoozed.filter(matchHost);
    const hostAcknowledged = allAcknowledged.filter(matchHost);
    const hostRecent = allRecent.filter(matchHost);
    const combined = [...hostOpen, ...hostSnoozed, ...hostAcknowledged, ...hostRecent];
    return {
      byHostAll: combined,
      critCount: combined.filter((a) => a.severity === "critical").length,
      warnCount: combined.filter((a) => a.severity === "warning").length,
      open: allOpen.filter(matchAll),
      snoozed: allSnoozed.filter(matchAll),
      acknowledged: allAcknowledged.filter(matchAll),
      recent: allRecent.filter(matchAll),
    };
  }, [allOpen, allSnoozed, allAcknowledged, allRecent, activeHost, severity]);

  const showHost = multiHost && activeHost === "all";
  const unseen = data ? notAllClear(data, activeHost) : null;
  const nextWake = snoozed.reduce<number | null>((m, a) => (a.snoozedUntil !== null && (m === null || a.snoozedUntil < m) ? a.snoozedUntil : m), null);

  const clearFilters = () => {
    setSeverity("all");
    setHost("all");
  };

  const acknowledgeAll = async () => {
    const targets = open;
    if (targets.length === 0 || ackingAll) return;
    setAckingAll(true);
    try {
      const results = await Promise.allSettled(
        targets.map((alert) => bulkAct.mutateAsync({ alert, action: { type: "ack" } })),
      );
      const acked = targets.filter((_, i) => results[i]?.status === "fulfilled");
      const failed = targets.length - acked.length;
      if (acked.length > 0) {
        toast(`Acknowledged ${acked.length} ${acked.length === 1 ? "alert" : "alerts"}`, {
          tone: "ok",
          ...(failed > 0 ? { detail: `${failed} could not be acknowledged.` } : {}),
          action: {
            label: "Undo",
            onClick: () => {
              void Promise.allSettled(acked.map((alert) => bulkAct.mutateAsync({ alert, action: { type: "unack" } }))).then((undoResults) => {
                const ok = undoResults.filter((r) => r.status === "fulfilled").length;
                if (ok > 0) toast(`Moved ${ok} ${ok === 1 ? "alert" : "alerts"} back to Open`, { tone: "ok" });
              });
            },
          },
        });
      } else {
        toast("Could not acknowledge alerts", { tone: "error" });
      }
    } finally {
      setAckingAll(false);
    }
  };

  const ackAll =
    open.length > 1 ? (
      <Button
        size="sm"
        variant={desk ? "secondary" : "ghost"}
        {...(desk ? {} : { className: "font-normal! text-fg-2!" })}
        loading={ackingAll}
        icon={<CheckCheck size={16} aria-hidden />}
        onClick={() => void acknowledgeAll()}
      >
        Acknowledge all
      </Button>
    ) : undefined;
  const table = (label: string, alerts: Alert[] | undefined, live: boolean) => (
    <AlertTable
      label={label}
      alerts={alerts}
      now={now}
      multiHost={multiHost}
      showHost={showHost}
      {...(live ? { onMenu: setMenu, onRun: runAction, busy: (a: Alert) => busy.has(a.id) || ackingAll } : {})}
    />
  );

  return (
    <Page
      desk
      title="Alerts"
      subtitle={data ? <Freshness updatedAt={data.checkedAt ?? q.dataUpdatedAt} stale={q.isError} /> : undefined}
      back="/"
      inSidebar
      actions={
        desk ? (
          <div className="flex items-center gap-2">
            {ackAll}
            <Button size="sm" icon={<SettingsIcon size={16} aria-hidden />} to="/settings#notifications">
              Notification settings
            </Button>
          </div>
        ) : (
          <IconButton label="Notification settings" icon={<SettingsIcon size={21} />} to="/settings#notifications" />
        )
      }
      toolbar={
        showFilters ? (
          <div className={cx("flex flex-wrap items-center gap-2 px-gutter py-2", !data && "invisible")}>
            <div className="flex items-center gap-1.5" role="group" aria-label="Filter alerts by severity">
              <Chip selected={severity === "all"} onClick={() => setSeverity("all")} count={byHostAll.length}>
                All
              </Chip>
              <Chip selected={severity === "critical"} onClick={() => setSeverity("critical")} count={critCount}>
                Critical
              </Chip>
              <Chip selected={severity === "warning"} onClick={() => setSeverity("warning")} count={warnCount}>
                Warning
              </Chip>
            </div>
            {multiHost && (
              <div className="ml-auto desk:ml-0">
                <Select
                  compact
                  label="Host"
                  value={activeHost}
                  onChange={setHost}
                  options={[
                    { value: "all", label: "All hosts" },
                    ...(data?.hosts ?? []).map((h) => ({ value: h.id, label: h.name })),
                  ]}
                />
              </div>
            )}
          </div>
        ) : undefined
      }
    >
      {!data && q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !data ? (
        <Section title="Open">
          {desk ? (
            table("Open alerts", undefined, true)
          ) : (
            <Card pad="none">
              <SkeletonRows count={4} />
            </Card>
          )}
        </Section>
      ) : (
        <>
          <Section title="Open" action={desk ? undefined : ackAll}>
            {open.length === 0 ? (
              <Card>
                {isFiltered && allOpen.length > 0 ? (
                  <EmptyState
                    icon={<CircleCheck size={22} />}
                    title="No matching open alerts"
                    description="No open alerts match the current filter."
                    action={
                      <Button size="sm" variant="secondary" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : unseen ? (
                  <EmptyState icon={<TriangleAlert size={22} />} {...unseen} />
                ) : (
                  <EmptyState
                    icon={<CircleCheck size={22} />}
                    title={allSnoozed.length || allAcknowledged.length ? "Nothing needs attention" : "All clear"}
                    description={
                      allSnoozed.length || allAcknowledged.length
                        ? "Snoozed and acknowledged alerts are below; they do not count or notify."
                        : "PocketPVE checks the host every minute and notifies enabled devices when something needs attention."
                    }
                  />
                )}
              </Card>
            ) : desk ? (
              table("Open alerts", open, true)
            ) : (
              <Card pad="none">
                {open.map((a) => (
                  <AlertRow
                    key={a.id}
                    alert={a}
                    now={now}
                    multiHost={multiHost} showHost={showHost}
                    busy={busy.has(a.id) || ackingAll}
                    onMenu={setMenu}
                    onQuickAction={runAction}
                  />
                ))}
              </Card>
            )}
          </Section>
          {snoozed.length > 0 && (
            <Group id="snoozed" bare={desk} title="Snoozed" count={snoozed.length} hint={nextWake !== null ? `next in ${formatTimeLeft(nextWake, now)}` : undefined}>
              {desk
                ? table("Snoozed alerts", snoozed, true)
                : snoozed.map((a) => <AlertRow key={a.id} alert={a} now={now} multiHost={multiHost} showHost={showHost} onMenu={setMenu} />)}
            </Group>
          )}
          {acknowledged.length > 0 && (
            <Group id="acknowledged" bare={desk} title="Acknowledged" count={acknowledged.length}>
              {desk
                ? table("Acknowledged alerts", acknowledged, true)
                : acknowledged.map((a) => <AlertRow key={a.id} alert={a} now={now} multiHost={multiHost} showHost={showHost} onMenu={setMenu} />)}
            </Group>
          )}
          <Section title="Recent">
            {recent.length === 0 ? (
              <Card pad="none">
                <EmptyState
                  compact
                  icon={<BellRing size={18} aria-hidden />}
                  title={isFiltered && allRecent.length > 0 ? "No matching recent alerts" : "Nothing resolved this week"}
                />
              </Card>
            ) : desk ? (
              table("Recent alerts", recent.slice(0, 50), false)
            ) : (
              <Card pad="none">
                {recent.slice(0, 50).map((a) => (
                  <AlertRow key={a.id} alert={a} now={now} multiHost={multiHost} showHost={showHost} />
                ))}
              </Card>
            )}
          </Section>
        </>
      )}
      <AlertActionSheet alert={menu} now={now} onClose={() => setMenu(undefined)} onRun={runAction} />
    </Page>
  );
}
