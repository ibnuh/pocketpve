import { AlarmClock, AlarmClockOff, BellOff, BellRing, Check, ChevronDown, ChevronLeft, CircleCheck, EllipsisVertical, ExternalLink, Settings as SettingsIcon, Undo2, X } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { SNOOZE_OPTIONS, openAlertUrl, useAlertAction, useAlerts, type Alert, type AlertAction } from "../lib/alerts.ts";
import { errorMessage } from "../lib/api.ts";
import { cx } from "../lib/cx.ts";
import { formatRelative, formatTimeLeft } from "../lib/format.ts";
import { useLongPress, useNow } from "../lib/hooks.ts";
import { toast } from "../lib/toast.ts";
import { BottomSheet, Card, EmptyState, ErrorState, Freshness, IconButton, ListRow, Page, Section, SheetAction, SkeletonRows, StatusBadge, StatusDot } from "../components/ui/index.ts";

const untilLabel = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function timeLine(a: Alert, now: number): string {
  if (a.resolvedAt !== null) {
    const how = a.closedBy === "dismissed" ? "dismissed" : a.closedBy === "muted" ? "muted" : "resolved";
    return `${how} ${formatRelative(a.resolvedAt, now)} · opened ${formatRelative(a.firstSeen, now)}`;
  }
  if (a.snoozedUntil !== null && a.snoozedUntil > now) return `snoozed, ${formatTimeLeft(a.snoozedUntil, now)} left · since ${formatRelative(a.firstSeen, now)}`;
  if (a.ackedAt !== null) return `acknowledged ${formatRelative(a.ackedAt, now)} · since ${formatRelative(a.firstSeen, now)}`;
  return `since ${formatRelative(a.firstSeen, now)}`;
}

function AlertRow({ alert, now, showHost, onMenu }: { alert: Alert; now: number; showHost: boolean; onMenu?: (a: Alert) => void }) {
  const navigate = useNavigate();
  const open = alert.resolvedAt === null;
  const quiet = alert.ackedAt !== null || (alert.snoozedUntil !== null && alert.snoozedUntil > now);
  const tone = !open ? "off" : alert.severity === "critical" ? "err" : "warn";
  const longPress = useLongPress(() => onMenu?.(alert));
  const title = showHost ? `${alert.hostName}: ${alert.title}` : alert.title;
  return (
    <ListRow
      align="start"
      leading={<StatusDot tone={tone} status={open ? alert.severity : "resolved"} />}
      title={<span className="line-clamp-2 whitespace-normal">{title}</span>}
      subtitle={
        <>
          <span className="block whitespace-normal">{alert.body}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 whitespace-normal">
            {open && <StatusBadge tone={quiet ? "off" : tone} label={alert.severity} />}
            <span className="num text-fg-3">{timeLine(alert, now)}</span>
          </span>
        </>
      }
      chevron={!onMenu}
      onClick={() => openAlertUrl(alert.url, (path) => void navigate(path))}
      {...(onMenu
        ? {
            pressProps: longPress,
            action: <IconButton label={`Actions for ${title}`} icon={<EllipsisVertical size={20} />} onClick={() => onMenu(alert)} />,
          }
        : {})}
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
function Group({ id, title, count, hint, children }: { id: string; title: string; count: number; hint?: string; children: ReactNode }) {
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
        <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-fg-2">{title}</h2>
        <span className="num rounded-chip bg-surface-3 px-1.5 text-2xs font-semibold text-fg-2">{count}</span>
        {hint && <span className="num min-w-0 flex-1 truncate text-13 text-fg-3">{hint}</span>}
        <ChevronDown size={18} className={cx("ml-auto shrink-0 text-fg-3 transition-transform duration-150", collapsed && "-rotate-90")} aria-hidden />
      </button>
      {!collapsed && (
        <div id={bodyId}>
          <Card pad="none">{children}</Card>
        </div>
      )}
    </section>
  );
}

const DONE: Record<AlertAction["type"], string> = {
  ack: "Acknowledged",
  unack: "Moved back to Open",
  snooze: "Snoozed",
  unsnooze: "Snooze ended",
  dismiss: "Dismissed",
  mute: "Muted",
};

/** The row menu: acknowledge, snooze, dismiss, mute, open. */
function AlertActionSheet({ alert, now, onClose }: { alert: Alert | undefined; now: number; onClose: () => void }) {
  const navigate = useNavigate();
  const act = useAlertAction();
  const [view, setView] = useState<"menu" | "snooze">("menu");
  // Keep rendering the last alert while the sheet animates out.
  const last = useRef(alert);
  if (alert) last.current = alert;
  const a = alert ?? last.current;
  if (!a) return null;

  const snoozed = a.snoozedUntil !== null && a.snoozedUntil > now;
  const acked = a.ackedAt !== null;
  const close = () => {
    onClose();
    setTimeout(() => setView("menu"), 200);
  };
  const run = (action: AlertAction, detail?: string) => {
    close();
    act.mutate(
      { alert: a, action },
      {
        onSuccess: () => toast(DONE[action.type], { tone: "ok", detail }),
        onError: (e) => toast(`Could not ${action.type === "unack" ? "move it back" : action.type === "unsnooze" ? "end the snooze" : action.type}`, { tone: "error", detail: errorMessage(e) }),
      },
    );
  };

  return (
    <BottomSheet
      pad="none"
      open={!!alert}
      onClose={close}
      title={view === "snooze" ? "Snooze for" : a.title}
      subtitle={view === "snooze" ? a.title : `${a.hostName} · ${a.severity}${snoozed ? ` · snoozed, ${formatTimeLeft(a.snoozedUntil, now)} left` : acked ? " · acknowledged" : ""}`}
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
            <SheetAction icon={<Undo2 size={18} aria-hidden />} label="Move back to Open" description="Count and notify again" onClick={() => run({ type: "unack" })} />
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
            description="Hide and silence it for 1 hour to 1 week"
            trailing={<ChevronLeft size={18} className="rotate-180 text-fg-3" aria-hidden />}
            onClick={() => setView("snooze")}
          />
          {snoozed && <SheetAction icon={<AlarmClockOff size={18} aria-hidden />} label="End snooze" description="Count it again now" onClick={() => run({ type: "unsnooze" })} />}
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
  const showHost = (data?.hosts?.length ?? 1) > 1;
  const [menu, setMenu] = useState<Alert | undefined>();
  const snoozed = data?.snoozed ?? [];
  const acknowledged = data?.acknowledged ?? [];
  const nextWake = snoozed.reduce<number | null>((m, a) => (a.snoozedUntil !== null && (m === null || a.snoozedUntil < m) ? a.snoozedUntil : m), null);

  return (
    <Page
      desk
      title="Alerts"
      subtitle={data ? <Freshness updatedAt={data.checkedAt ?? q.dataUpdatedAt} stale={q.isError} /> : undefined}
      back="/"
      inSidebar
      actions={<IconButton label="Notification settings" icon={<SettingsIcon size={21} />} to="/settings#notifications" />}
    >
      {!data && q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !data ? (
        <Card pad="none">
          <SkeletonRows count={4} />
        </Card>
      ) : (
        <>
          <Section title="Open">
            {data.open.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<CircleCheck size={22} />}
                  title={snoozed.length || acknowledged.length ? "Nothing needs attention" : "All clear"}
                  description={
                    snoozed.length || acknowledged.length
                      ? "Snoozed and acknowledged alerts are below; they do not count or notify."
                      : "PocketPVE checks the host every minute and notifies enabled devices when something needs attention."
                  }
                />
              </Card>
            ) : (
              <Card pad="none">
                {data.open.map((a) => (
                  <AlertRow key={a.id} alert={a} now={now} showHost={showHost} onMenu={setMenu} />
                ))}
              </Card>
            )}
          </Section>
          {snoozed.length > 0 && (
            <Group id="snoozed" title="Snoozed" count={snoozed.length} hint={nextWake !== null ? `next in ${formatTimeLeft(nextWake, now)}` : undefined}>
              {snoozed.map((a) => (
                <AlertRow key={a.id} alert={a} now={now} showHost={showHost} onMenu={setMenu} />
              ))}
            </Group>
          )}
          {acknowledged.length > 0 && (
            <Group id="acknowledged" title="Acknowledged" count={acknowledged.length}>
              {acknowledged.map((a) => (
                <AlertRow key={a.id} alert={a} now={now} showHost={showHost} onMenu={setMenu} />
              ))}
            </Group>
          )}
          <Section title="Recent">
            {data.recent.length === 0 ? (
              <Card>
                <EmptyState icon={<BellRing size={22} />} title="Nothing resolved this week" />
              </Card>
            ) : (
              <Card pad="none">
                {data.recent.slice(0, 50).map((a) => (
                  <AlertRow key={a.id} alert={a} now={now} showHost={showHost} />
                ))}
              </Card>
            )}
          </Section>
        </>
      )}
      <AlertActionSheet alert={menu} now={now} onClose={() => setMenu(undefined)} />
    </Page>
  );
}
