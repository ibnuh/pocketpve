/** Settings > Notifications: Web Push on this device, a test push, other channels, and the alert rules. */
import { BellOff, BellRing, Send, Share, Smartphone, SquarePlus } from "lucide-react";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../lib/api.ts";
import {
  alertKeys,
  devicePushQuery,
  disablePush,
  enablePush,
  removeAllPushDevices,
  removePushDevice,
  sendTestPush,
  useAlertSettings,
  useAlerts,
  useDevicePush,
  usePushKey,
  useUpdateAlertSettings,
  type AlertSettings,
  type Mute,
  type PushDevice,
  type RuleId,
  type SettingsPatch,
  withCurrent,
} from "../../lib/alerts.ts";
import { useChannels } from "../../lib/channels.ts";
import { useInstallState } from "../../lib/install.ts";
import { toast } from "../../lib/toast.ts";
import { ChannelSettings } from "./Channels.tsx";
import { PingSettings } from "./Ping.tsx";
import { QuietHours } from "./QuietHours.tsx";
import { After, Button, Card, ConfirmSheet, EmptyState, ErrorState, ListRow, Meta, Section, Select, Skeleton, Switch } from "../ui/index.ts";
import { cx } from "../../lib/cx.ts";
import { COLUMNS } from "./layout.ts";

const Note = ({ tone = "warn", children }: { tone?: "warn" | "plain"; children: React.ReactNode }) => (
  <p className={tone === "warn" ? "rounded-control bg-warn-soft px-3 py-2.5 text-sm leading-relaxed" : "text-sm leading-relaxed text-fg-2"}>{children}</p>
);

const addedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** Every device the server pushes to, so one that is lost or unknown can be removed. */
function Devices() {
  const qc = useQueryClient();
  const list = useDevicePush().data?.list;
  const [busy, setBusy] = useState(false);
  // What is being confirmed; kept while the sheet closes, so it can animate out.
  const [ask, setAsk] = useState<{ device: PushDevice | null; open: boolean }>({ device: null, open: false });
  if (!list?.length) return null;

  const remove = () => {
    const d = ask.device;
    setBusy(true);
    (d ? removePushDevice(d) : removeAllPushDevices())
      .then(() => toast(d ? `${d.device} removed` : "All devices removed", { tone: "ok" }))
      .catch((e: unknown) => toast("Could not remove", { tone: "error", detail: errorMessage(e) }))
      .finally(() => {
        setBusy(false);
        void qc.invalidateQueries({ queryKey: alertKeys.device });
      });
  };
  const one = ask.device;

  return (
    <div className="mt-3 space-y-2">
      <p className="px-1 text-13 font-medium text-fg-2">Devices that get notifications</p>
      <Card pad="none">
        {list.map((d) => (
          <ListRow
            key={d.id}
            leading={<Smartphone size={18} className={d.current ? "text-accent" : "text-fg-3"} aria-hidden />}
            title={d.device}
            subtitle={<Meta items={[d.current && "This device", d.createdAt > 0 && `Added ${addedFormat.format(d.createdAt)}`]} />}
            action={
              <Button variant="secondary" className="mr-3" disabled={busy} onClick={() => setAsk({ device: d, open: true })}>
                Remove
              </Button>
            }
          />
        ))}
      </Card>
      <Button variant="danger-soft" full disabled={busy} onClick={() => setAsk({ device: null, open: true })}>
        Remove all
      </Button>
      <ConfirmSheet
        open={ask.open}
        onClose={() => setAsk({ ...ask, open: false })}
        onConfirm={remove}
        title={one ? `Remove ${one.device}?` : "Remove all devices?"}
        subject={one ? one.device : list.length === 1 ? "1 device" : `${list.length} devices`}
        message={one ? "It gets no more notifications until they are enabled on it again." : "They get no more notifications until they are enabled on each again."}
        confirmLabel={one ? "Remove device" : "Remove all"}
      />
    </div>
  );
}

function ThisDevice() {
  const qc = useQueryClient();
  const install = useInstallState();
  const device = useDevicePush();
  const d = device.data;
  const key = usePushKey(d?.support === "ok");
  const [busy, setBusy] = useState<"enable" | "disable" | "test" | null>(null);

  const refresh = () => void qc.invalidateQueries({ queryKey: alertKeys.device });

  const run = (kind: "enable" | "disable" | "test", action: Promise<unknown>, failureTitle: string) => {
    setBusy(kind);
    action
      .catch((e: unknown) => toast(failureTitle, { tone: "error", detail: errorMessage(e) }))
      .finally(() => {
        setBusy(null);
        refresh();
      });
  };
  // Not async on purpose: the permission prompt must come from the tap itself.
  const enable = () => {
    if (!key.data) return;
    run("enable", enablePush(key.data).then(() => toast("Notifications enabled on this device", { tone: "ok" })), "Could not enable notifications");
  };
  const disable = () =>
    run("disable", disablePush().then(() => toast("Notifications turned off on this device", { tone: "ok" })), "Could not turn notifications off");
  const test = () =>
    run(
      "test",
      sendTestPush().then((r) => {
        if (r.sent > 0) toast("Test notification sent", { tone: "ok", detail: "It should arrive within a few seconds." });
        else toast("The push service refused the test", { tone: "error", detail: r.removed ? "This device's subscription has expired; enable notifications again." : undefined });
      }),
      "Test failed",
    );

  if (!d && device.isError) return <ErrorState error={device.error} onRetry={() => void device.refetch()} retrying={device.isFetching} />;
  if (!d) return <Skeleton className="h-10 w-full" />;

  if (d.support === "ios-install" || (install === "ios" && d.support !== "ok"))
    return (
      <div className="space-y-3">
        <Note>
          On iPhone and iPad, notifications only work when PocketPVE is installed on the Home Screen (iOS 16.4 or later) and
          opened from there.
        </Note>
        <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-relaxed">
          <li>
            In Safari, tap <Share size={14} className="inline align-[-2px]" aria-hidden /> <strong className="font-medium">Share</strong>,
            then <SquarePlus size={14} className="inline align-[-2px]" aria-hidden />{" "}
            <strong className="font-medium">Add to Home Screen</strong>.
          </li>
          <li>Open PocketPVE from the Home Screen and come back to this screen.</li>
        </ol>
      </div>
    );
  if (d.support === "insecure")
    return (
      <Note>
        Push notifications need an <strong className="font-semibold">https://</strong> address. Open PocketPVE over HTTPS (for
        example through <span tabIndex={-1} className="select-text font-mono text-13">tailscale serve</span>) to enable them.
      </Note>
    );
  if (d.support === "unsupported") return <Note>This browser does not support push notifications.</Note>;
  if (d.support === "no-worker")
    return <Note>The app's service worker is not running (development build, or the browser blocked it). Reload the app to try again.</Note>;

  if (d.permission === "denied")
    return (
      <Note>Notifications are blocked for PocketPVE. Allow them in the browser's site settings (or the system settings), then reload.</Note>
    );

  return (
    <div className="space-y-3">
      <p className="flex items-center gap-2 text-sm">
        {d.subscribed ? (
          <>
            <BellRing size={18} className="shrink-0 text-ok" aria-hidden /> This device gets a notification when an alert opens.
          </>
        ) : (
          <>
            <BellOff size={18} className="shrink-0 text-fg-3" aria-hidden /> Get a notification on this device when something on the
            host needs attention, even with the app closed.
          </>
        )}
      </p>
      {d.subscribed ? (
        <div className="flex gap-2">
          <Button full loading={busy === "test"} disabled={!!busy} onClick={test} icon={<Send size={16} aria-hidden />}>
            Send test
          </Button>
          <Button full variant="ghost" loading={busy === "disable"} disabled={!!busy} onClick={disable}>
            Turn off
          </Button>
        </div>
      ) : (
        <Button
          variant="primary"
          full
          loading={busy === "enable" || key.isPending}
          disabled={!!busy || !key.data}
          onClick={enable}
          icon={<BellRing size={18} aria-hidden />}
        >
          Enable notifications
        </Button>
      )}
    </div>
  );
}

const pct = (current: number, values: number[], below?: number, above?: number) =>
  withCurrent(values, current).map((v) => ({ value: String(v), label: `${v}%`, disabled: v !== current && ((below !== undefined && v >= below) || (above !== undefined && v <= above)) }));

/** Day options; `above` disables values at or below it, `below` values at or above it. */
const days = (current: number, values: number[], above?: number, below?: number) =>
  withCurrent(values, current).map((v) => ({ value: String(v), label: `${v} ${v === 1 ? "day" : "days"}`, disabled: v !== current && ((above !== undefined && v <= above) || (below !== undefined && v >= below)) }));

function Rules() {
  const q = useAlertSettings();
  const update = useUpdateAlertSettings();
  const [draft, setS] = useState<AlertSettings | undefined>(q.data);
  useEffect(() => setS(q.data), [q.data]);
  // The copy lags one frame behind the first answer; showing the placeholder again moves what is below.
  const s = draft ?? q.data;

  if (!s && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!s) return <Skeleton className="h-40 w-full" />;

  const change = (patch: SettingsPatch) => {
    // Optimistic: the switch moves at once and snaps back if the server refuses.
    const merged = structuredClone(s);
    for (const [k, v] of Object.entries(patch)) Object.assign(merged, { [k]: typeof v === "object" ? { ...(merged[k as keyof AlertSettings] as object), ...v } : v });
    setS(merged);
    update.mutate(patch, {
      onError: (e) => {
        setS(q.data);
        toast("Could not save", { tone: "error", detail: errorMessage(e) });
      },
    });
  };

  return (
    <Card pad="none">
      <div className="px-4">
        <Switch
          label="Guest stopped unexpectedly"
          description="A running VM or container stopped without a stop or shutdown task."
          checked={s.guestStopped.enabled}
          onChange={(v) => change({ guestStopped: { enabled: v } })}
        />
      </div>
      <div className="px-4">
        <Switch
          label="Failed tasks"
          description="Any task that ended with an error, backups included."
          checked={s.taskFailed.enabled}
          onChange={(v) => change({ taskFailed: { enabled: v } })}
        />
        {s.taskFailed.enabled && (
          <Switch
            className="pb-3"
            label="Only backups"
            description="Ignore failures of other tasks."
            checked={s.taskFailed.backupsOnly}
            onChange={(v) => change({ taskFailed: { backupsOnly: v } })}
          />
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Storage almost full"
          description={`Warning at ${s.storage.warnPct}%, critical at ${s.storage.critPct}%.`}
          checked={s.storage.enabled}
          onChange={(v) => change({ storage: { enabled: v } })}
        />
        {s.storage.enabled && (
          <div className="grid grid-cols-2 gap-3 pb-4">
            <Select
              label="Warning"
              value={String(s.storage.warnPct)}
              options={pct(s.storage.warnPct, [70, 75, 80, 85, 90, 95], s.storage.critPct)}
              onChange={(v) => change({ storage: { warnPct: Number(v) } })}
            />
            <Select
              label="Critical"
              value={String(s.storage.critPct)}
              options={pct(s.storage.critPct, [80, 85, 90, 95, 98], undefined, s.storage.warnPct)}
              onChange={(v) => change({ storage: { critPct: Number(v) } })}
            />
          </div>
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Storage filling up"
          description={`The usage trend of the last weeks reaches 100% within ${s.storageForecast.warnDays} days (warning) or ${s.storageForecast.critDays} days (critical). Read hourly.`}
          checked={s.storageForecast.enabled}
          onChange={(v) => change({ storageForecast: { enabled: v } })}
        />
        {s.storageForecast.enabled && (
          <div className="grid grid-cols-2 gap-3 pb-4">
            <Select
              label="Warning within"
              value={String(s.storageForecast.warnDays)}
              options={days(s.storageForecast.warnDays, [7, 14, 21, 30, 60], s.storageForecast.critDays)}
              onChange={(v) => change({ storageForecast: { warnDays: Number(v) } })}
            />
            <Select
              label="Critical within"
              value={String(s.storageForecast.critDays)}
              options={days(s.storageForecast.critDays, [1, 2, 3, 5, 7, 14], undefined, s.storageForecast.warnDays)}
              onChange={(v) => change({ storageForecast: { critDays: Number(v) } })}
            />
          </div>
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Guest not backed up"
          description={`A guest's newest backup is older than ${s.backupAge.days} ${s.backupAge.days === 1 ? "day" : "days"}, or there is none. Read every 10 minutes.`}
          checked={s.backupAge.enabled}
          onChange={(v) => change({ backupAge: { enabled: v } })}
        />
        {s.backupAge.enabled && (
          <div className="pb-4">
            <Select
              label="Alert after"
              value={String(s.backupAge.days)}
              options={withCurrent([1, 2, 3, 7, 14, 30], s.backupAge.days).map((n) => ({ value: String(n), label: `${n} ${n === 1 ? "day" : "days"} without a backup` }))}
              onChange={(v) => change({ backupAge: { days: Number(v) } })}
            />
          </div>
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Backups on a failing disk"
          description="Every backup of some guests sits on one disk that reports SMART trouble (needs SSH_TARGET to map storages to disks)."
          checked={s.backupDegraded.enabled}
          onChange={(v) => change({ backupDegraded: { enabled: v } })}
        />
      </div>
      <div className="px-4">
        <Switch
          label="Disk health (SMART)"
          description="Health not PASSED, or reallocated, pending or uncorrectable sectors rising. Read every 30 minutes."
          checked={s.smart.enabled}
          onChange={(v) => change({ smart: { enabled: v } })}
        />
      </div>
      <div className="px-4">
        <Switch
          label="Temperature"
          description="A host sensor reached its limit (needs SSH_TARGET)."
          checked={s.temperature.enabled}
          onChange={(v) => change({ temperature: { enabled: v } })}
        />
        {s.temperature.enabled && (
          <div className="pb-4">
            <Select
              label="Alert at"
              value={s.temperature.threshold}
              options={[
                { value: "crit", label: "The sensor's critical limit" },
                { value: "high", label: "The sensor's high limit" },
              ]}
              onChange={(v) => change({ temperature: { threshold: v } })}
            />
          </div>
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Reboot required"
          description="A new kernel or updated packages wait for a host reboot."
          checked={s.rebootRequired.enabled}
          onChange={(v) => change({ rebootRequired: { enabled: v } })}
        />
      </div>
      <div className="px-4">
        <Switch
          label="Proxmox unreachable"
          description="The API did not answer for several checks in a row (one check a minute). Recovery is always notified, unless you acknowledged or snoozed the alert."
          checked={s.unreachable.enabled}
          onChange={(v) => change({ unreachable: { enabled: v } })}
        />
        {s.unreachable.enabled && (
          <div className="pb-4">
            <Select
              label="Alert after"
              value={String(s.unreachable.checks)}
              options={withCurrent([1, 2, 3, 5, 10, 15], s.unreachable.checks).map((n) => ({ value: String(n), label: `more than ${n} failed check${n === 1 ? "" : "s"}` }))}
              onChange={(v) => change({ unreachable: { checks: Number(v) } })}
            />
          </div>
        )}
      </div>
      <div className="px-4">
        <Switch
          label="Push when resolved"
          description="Also send a push notification when an alert clears. Other channels have their own switch."
          checked={s.notifyResolved}
          onChange={(v) => change({ notifyResolved: v })}
        />
      </div>
    </Card>
  );
}

const RULE_NAMES: Record<RuleId, string> = {
  guestStopped: "Guest stopped",
  taskFailed: "Failed tasks",
  storage: "Storage almost full",
  smart: "Disk health",
  temperature: "Temperature",
  rebootRequired: "Reboot required",
  unreachable: "Proxmox unreachable",
  storageForecast: "Storage filling up",
  backupAge: "Guest not backed up",
  backupDegraded: "Backups on a failing disk",
};

/** Settings > Notifications > Muted: subjects muted from an alert's menu, with an unmute. */
function Muted() {
  const q = useAlertSettings();
  const hosts = useAlerts().data?.hosts;
  const update = useUpdateAlertSettings();
  const [busy, setBusy] = useState<string | null>(null);
  const muted = q.data?.muted;

  if (!muted && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!muted) return <Skeleton className="h-14 w-full" />;
  if (!muted.length)
    return (
      <Card pad="none">
        <EmptyState compact icon={<BellOff size={18} aria-hidden />} title="Nothing muted" description="Mute a guest, storage, disk or sensor from an alert's menu on the Alerts screen." />
      </Card>
    );

  const id = (m: Mute) => `${m.host}\n${m.rule}\n${m.subject}`;
  const hostName = (h: string) => hosts?.find((x) => x.id === h)?.name ?? h;
  const unmute = (m: Mute) => {
    setBusy(id(m));
    update.mutate(
      { unmute: { host: m.host, rule: m.rule, subject: m.subject } },
      {
        onSuccess: () => toast(`Unmuted ${m.label}`, { tone: "ok", detail: "It alerts again from the next check." }),
        onError: (e) => toast("Could not unmute", { tone: "error", detail: errorMessage(e) }),
        onSettled: () => setBusy(null),
      },
    );
  };
  return (
    <Card pad="none">
      {muted.map((m) => (
        <ListRow
          key={id(m)}
          leading={<BellOff size={18} className="text-fg-3" aria-hidden />}
          title={m.label}
          subtitle={<Meta items={[RULE_NAMES[m.rule], (hosts?.length ?? 0) > 1 && hostName(m.host)]} />}
          action={
            <Button variant="secondary" className="mr-3" loading={busy === id(m)} disabled={!!busy} onClick={() => unmute(m)}>
              Unmute
            </Button>
          }
        />
      ))}
    </Card>
  );
}

export function NotificationSettings() {
  const rules = useAlertSettings();
  // The demo has no push: nothing to ask about.
  const device = useQuery({ ...devicePushQuery, staleTime: 30_000, enabled: !import.meta.env.VITE_DEMO });
  const channels = useChannels();
  const deviceKnown = !!import.meta.env.VITE_DEMO || !device.isPending;
  const channelsKnown = !!import.meta.env.VITE_DEMO || !channels.isPending;
  // `/settings#notifications` (from the Alerts screen) scrolls here once the section exists.
  useEffect(() => {
    if (window.location.hash === "#notifications") document.getElementById("notifications")?.scrollIntoView();
  }, []);
  return (
    <div id="notifications" className={cx("scroll-mt-4", COLUMNS)}>
      <div>
      <Section title="Notifications">
        <Card>
          {import.meta.env.VITE_DEMO ? (
            <p className="text-sm leading-relaxed text-fg-2">
              Push notifications are off in the demo: they need a real server to send them. Alerts still show in the app, under
              the bell.
            </p>
          ) : (
            <ThisDevice />
          )}
        </Card>
        {!import.meta.env.VITE_DEMO && <Devices />}
      </Section>
      <After ready={deviceKnown}>
      <Section title="Channels">
        {import.meta.env.VITE_DEMO ? (
          <Card>
            <p className="text-sm leading-relaxed text-fg-2">
              Notification channels (ntfy, Telegram, Gotify, e-mail, webhooks) and the daily summary send messages from a real
              PocketPVE server, so they are not available in the demo.
            </p>
          </Card>
        ) : (
          <ChannelSettings />
        )}
      </Section>
      </After>
      </div>
      <After ready={deviceKnown && channelsKnown}>
      <Section title="Alert rules">
        <Rules />
      </Section>
      <After ready={!rules.isPending}>
        <Section title="Quiet hours">
          <QuietHours />
        </Section>
        <Section title="Outage ping">
          <PingSettings />
        </Section>
        <Section title="Muted">
          <Muted />
        </Section>
      </After>
      </After>
    </div>
  );
}
