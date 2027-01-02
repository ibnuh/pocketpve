/**
 * Settings > Notifications > Channels: ntfy, Telegram, Gotify, email and a webhook, sent by
 * the server (so they arrive with no browser subscribed), plus the app address for links and
 * the daily summary. Secrets are write-only here: the server only says whether one is set.
 */
import { Bell, Mail, MessageSquare, Send, Webhook } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import {
  useChannels,
  useRemoveChannel,
  useTestChannel,
  useTestSummary,
  useUpdateChannel,
  useUpdateNotifySettings,
  type Channel,
  type ChannelKind,
  type LastResult,
  type SecretEdits,
} from "../../lib/channels.ts";
import { formatRelative } from "../../lib/format.ts";
import { useNow } from "../../lib/hooks.ts";
import { toast } from "../../lib/toast.ts";
import { TimeField } from "./TimeField.tsx";
import { BottomSheet, Button, Card, Chip, ConfirmSheet, ErrorState, ListRow, Select, Skeleton, StatusDot, Switch, TextField } from "../ui/index.ts";

const ICONS: Record<ChannelKind, React.ReactNode> = {
  ntfy: <Bell size={18} aria-hidden />,
  telegram: <Send size={18} aria-hidden />,
  gotify: <MessageSquare size={18} aria-hidden />,
  email: <Mail size={18} aria-hidden />,
  webhook: <Webhook size={18} aria-hidden />,
};

const BLURB: Record<ChannelKind, string> = {
  ntfy: "Push to the ntfy app (Android, iOS, desktop) through ntfy.sh or your own server.",
  telegram: "Messages from your own bot to a chat, group or channel.",
  gotify: "Push to your self-hosted Gotify server.",
  email: "Mail through any SMTP server.",
  webhook: "A signed JSON POST to your own endpoint.",
};

/** "delivered 2 min ago" / "failed: HTTP 401, 5 min ago". */
export function lastLine(last: LastResult | null, now: number): string | null {
  if (!last) return null;
  const when = formatRelative(last.at, now);
  const what = last.test ? (last.ok ? "Test delivered" : `Test failed: ${last.detail ?? "error"}`) : last.ok ? "Delivered" : `Failed: ${last.detail ?? "error"}`;
  return `${what}, ${when}`;
}

function statusOf(c: Channel, now: number): { tone: "ok" | "err" | "off" | "warn"; text: string } {
  if (!c.enabled) return { tone: "off", text: c.missing.length ? "Not set up" : "Off" };
  const line = lastLine(c.last, now);
  if (c.last && !c.last.ok) return { tone: "err", text: line! };
  return { tone: "ok", text: line ? `On · ${line[0]!.toLowerCase()}${line.slice(1)}` : "On · nothing sent yet" };
}

/* ------------------------------------------------------------------ secret field */

export function SecretField({
  label,
  isSet,
  edit,
  onEdit,
  error,
  hint,
}: {
  label: string;
  isSet: boolean;
  edit: string | null | undefined;
  onEdit: (v: string | null | undefined) => void;
  error?: string | undefined;
  hint?: string;
}) {
  if (typeof edit === "string")
    return (
      <TextField
        label={label}
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        value={edit}
        onChange={(v) => onEdit(v)}
        error={error}
        hint={hint}
        mono
        trailing={
          <button type="button" className="h-touch px-2 text-13 font-medium text-accent" onClick={() => onEdit(undefined)}>
            Cancel
          </button>
        }
      />
    );
  const state = edit === null ? "Will be cleared" : isSet ? "Set" : "Not set";
  return (
    <div>
      <p className="mb-1.5 text-13 font-medium text-fg-2">{label}</p>
      <div className="flex min-h-touch items-center gap-2 rounded-control border border-line-strong bg-surface-2 pl-3">
        <StatusDot tone={edit === null ? "warn" : isSet ? "ok" : "off"} />
        <span className="min-w-0 flex-1 truncate text-15">{state}</span>
        {edit === null ? (
          <Button size="sm" variant="ghost" onClick={() => onEdit(undefined)}>
            Undo
          </Button>
        ) : (
          <>
            {isSet && (
              <Button size="sm" variant="ghost" onClick={() => onEdit(null)}>
                Clear
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => onEdit("")}>
              {isSet ? "Replace" : "Set"}
            </Button>
          </>
        )}
      </div>
      {error ? (
        <p role="alert" className="mt-1.5 text-13 text-err">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1.5 text-13 text-fg-3">{hint}</p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ one channel */

type Draft = Record<string, unknown>;

/** The public fields of a channel, as the form edits them. */
function draftOf(c: Channel): Draft {
  const { kind: _k, name: _n, secrets: _s, missing: _m, last: _l, urlSet: _u, target: _t, topicSet: _p, ...rest } = c;
  return {
    ...rest,
    ...(Array.isArray(rest.tags) ? { tags: (rest.tags as string[]).join(", ") } : {}),
    // Never sent back by the server: an empty field keeps the saved one.
    ...(c.kind === "ntfy" ? { topic: "" } : c.kind === "webhook" ? { url: "" } : {}),
  };
}

function ChannelSheet({ channel, open, onClose }: { channel: Channel; open: boolean; onClose: () => void }) {
  const update = useUpdateChannel();
  const test = useTestChannel();
  const remove = useRemoveChannel();
  const now = useNow(10_000);
  const [draft, setDraft] = useState<Draft>(() => draftOf(channel));
  const [secrets, setSecrets] = useState<SecretEdits>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [confirmRemove, setConfirmRemove] = useState(false);

  // A fresh form each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    setDraft(draftOf(channel));
    setSecrets({});
    setErrors({});
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- only on open, not on each refetch

  const base = useMemo(() => draftOf(channel), [channel]);
  const changed = Object.keys(draft).filter((k) => String(draft[k]) !== String(base[k]));
  const secretChanges = Object.entries(secrets).filter(([, v]) => v !== undefined && v !== "");
  const dirty = changed.length > 0 || secretChanges.length > 0;
  const busy = update.isPending || test.isPending || remove.isPending;

  const str = (k: string) => String(draft[k] ?? "");
  const set = (k: string, v: unknown) => {
    setDraft((d) => ({ ...d, [k]: v }));
    setErrors((e) => ({ ...e, [k]: "" }));
  };
  const field = (k: string, label: string, opts: { hint?: string; placeholder?: string; mono?: boolean; type?: string; inputMode?: "numeric" | "url" | "email" } = {}) => (
    <TextField
      label={label}
      value={str(k)}
      onChange={(v) => set(k, v)}
      error={errors[k]}
      hint={opts.hint}
      placeholder={opts.placeholder}
      mono={opts.mono}
      type={opts.type ?? "text"}
      inputMode={opts.inputMode}
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
    />
  );
  const secret = (name: string, label: string, hint?: string) => (
    <SecretField
      label={label}
      isSet={!!channel.secrets[name]}
      edit={secrets[name]}
      onEdit={(v) => {
        setSecrets((s) => {
          const next = { ...s };
          if (v === undefined) delete next[name];
          else next[name] = v;
          return next;
        });
        setErrors((e) => ({ ...e, [`secrets.${name}`]: "" }));
      }}
      error={errors[`secrets.${name}`]}
      hint={hint}
    />
  );

  /** Saves what changed; resolves false when the server refused it. */
  const save = async (extra: Draft = {}): Promise<boolean> => {
    const patch: Draft = {};
    for (const k of changed) patch[k] = k === "port" ? Number(draft[k]) : draft[k];
    Object.assign(patch, extra);
    const s = Object.fromEntries(secretChanges);
    if (Object.keys(s).length) patch.secrets = s;
    if (!Object.keys(patch).length) return true;
    try {
      await update.mutateAsync({ kind: channel.kind, patch });
      setDraft((d) => ({ ...d, ...(channel.kind === "ntfy" ? { topic: "" } : channel.kind === "webhook" ? { url: "" } : {}) }));
      setSecrets({});
      setErrors({});
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.errors) setErrors(e.errors);
      toast("Could not save", { tone: "error", detail: errorMessage(e) });
      return false;
    }
  };

  const onSave = async () => {
    if (await save()) {
      toast(`${channel.name} saved`, { tone: "ok" });
      onClose();
    }
  };
  const onTest = async () => {
    if (!(await save())) return;
    try {
      await test.mutateAsync(channel.kind);
      toast("Test sent", { tone: "ok", detail: `Check ${channel.name}: it should arrive within a few seconds.` });
    } catch (e) {
      toast("Test failed", { tone: "error", detail: errorMessage(e) });
    }
  };
  const onRemove = () => {
    setConfirmRemove(false);
    remove.mutate(channel.kind, {
      onSuccess: () => {
        toast(`${channel.name} removed`, { tone: "ok", detail: "Its settings and secrets are deleted." });
        onClose();
      },
      onError: (e) => toast("Could not remove", { tone: "error", detail: errorMessage(e) }),
    });
  };

  const line = lastLine(channel.last, now);
  const configured = channel.enabled || channel.last !== null || channel.missing.length === 0 || Object.values(channel.secrets).some(Boolean);

  const lanSwitch = (
    <Switch
      label="On my LAN"
      description="Allows http:// to a private address (192.168.x, 10.x, Tailscale). Off: https:// only."
      checked={!!draft.lan}
      onChange={(v) => set("lan", v)}
    />
  );

  let fields: React.ReactNode = null;
  switch (channel.kind) {
    case "ntfy":
      fields = (
        <>
          {field("server", "Server", { hint: "https://ntfy.sh, or your own ntfy server.", mono: true, inputMode: "url" })}
          {lanSwitch}
          {field("topic", "Topic", {
            hint: channel.topicSet ? "A topic is saved and not shown. Leave empty to keep it." : "On ntfy.sh anyone who knows the topic can read it: pick a long random one.",
            mono: true,
          })}
          <Select
            label="Access"
            value={str("auth")}
            onChange={(v) => set("auth", v)}
            options={[
              { value: "none", label: "None (public topic)" },
              { value: "token", label: "Access token" },
              { value: "basic", label: "User name and password" },
            ]}
          />
          {draft.auth === "token" && secret("token", "Access token", "tk_… from your ntfy account.")}
          {draft.auth === "basic" && (
            <>
              {field("username", "User name")}
              {secret("password", "Password")}
            </>
          )}
          {field("tags", "Tags", { hint: "Optional, comma separated (ntfy shows emoji for names like 'computer').", placeholder: "proxmox" })}
        </>
      );
      break;
    case "telegram":
      fields = (
        <>
          {secret("botToken", "Bot token", "From @BotFather: 123456:ABC…")}
          {field("chatId", "Chat id", { hint: "Your user id, a group id (starts with -) or @channelname. Send the bot a message first.", mono: true })}
        </>
      );
      break;
    case "gotify":
      fields = (
        <>
          {field("url", "Server", { placeholder: "https://gotify.example.com", mono: true, inputMode: "url" })}
          {lanSwitch}
          {secret("appToken", "App token", "Apps > Create application in Gotify.")}
        </>
      );
      break;
    case "email":
      fields = (
        <>
          {field("host", "SMTP server", { placeholder: "smtp.example.com", mono: true })}
          <div className="grid grid-cols-2 gap-3">
            {field("port", "Port", { inputMode: "numeric", mono: true })}
            <Select
              label="Security"
              value={str("security")}
              onChange={(v) => {
                set("security", v);
                if (str("port") === "587" && v === "tls") set("port", 465);
                if (str("port") === "465" && v === "starttls") set("port", 587);
              }}
              options={[
                { value: "starttls", label: "STARTTLS" },
                { value: "tls", label: "TLS" },
              ]}
            />
          </div>
          {field("username", "User name", { hint: "Leave empty for a relay without login." })}
          {secret("password", "Password", "For Gmail and others with two-step sign-in: an app password.")}
          {field("from", "From", { placeholder: "PocketPVE <pve@example.com>", inputMode: "email" })}
          {field("to", "To", { placeholder: "you@example.com", hint: "Comma separated, up to 10.", inputMode: "email" })}
        </>
      );
      break;
    case "webhook":
      fields = (
        <>
          {field("url", "URL", {
            placeholder: "https://example.com/hooks/pve",
            mono: true,
            inputMode: "url",
            hint: channel.target ? `Saved for ${String(channel.target)}. Leave empty to keep it.` : "POST with a JSON body (see the docs). Redirects are not followed.",
          })}
          {lanSwitch}
          {field("headerName", "Secret header", { placeholder: "X-Api-Key", hint: "Optional: a header sent with a secret value.", mono: true })}
          {!!str("headerName") && secret("headerValue", "Header value")}
          {secret("hmacKey", "Signing key", "Optional: signs each body (X-PocketPVE-Signature: sha256=HMAC of timestamp.body).")}
        </>
      );
      break;
  }

  return (
    <>
      <BottomSheet
        open={open}
        onClose={onClose}
        locked={busy}
        title={channel.name}
        footer={
          <div className="flex gap-2">
            <Button full variant="secondary" loading={test.isPending} disabled={busy} onClick={() => void onTest()} icon={<Send size={16} aria-hidden />}>
              Send test
            </Button>
            <Button full variant="primary" loading={update.isPending && !test.isPending} disabled={busy || !dirty} onClick={() => void onSave()}>
              Save
            </Button>
          </div>
        }
      >
        <div className="space-y-4 pb-2">
          <p className="text-13 leading-relaxed text-fg-2">{BLURB[channel.kind]}</p>
          <Switch
            label="Send alerts here"
            description={line ?? "Nothing sent yet. Send a test first: it works while the channel is off."}
            checked={!!draft.enabled}
            onChange={(v) => set("enabled", v)}
          />
          {errors.enabled && <p className="text-13 text-err">{errors.enabled}</p>}
          {fields}
          <Select
            label="Alerts"
            value={str("minSeverity")}
            onChange={(v) => set("minSeverity", v)}
            options={[
              { value: "warning", label: "Warnings and critical" },
              { value: "critical", label: "Only critical" },
            ]}
          />
          <Switch
            label="Send resolves"
            description="Also tell when an alert clears. Recovery from 'Proxmox unreachable' is always sent."
            checked={!!draft.sendResolved}
            onChange={(v) => set("sendResolved", v)}
          />
          {configured && (
            <Button variant="danger-soft" full disabled={busy} loading={remove.isPending} onClick={() => setConfirmRemove(true)}>
              Remove {channel.name}
            </Button>
          )}
        </div>
      </BottomSheet>
      <ConfirmSheet
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={onRemove}
        title={`Remove ${channel.name}?`}
        subject={channel.name}
        message="Its settings and stored secrets are deleted. Alerts stop going there."
        confirmLabel={`Remove ${channel.name}`}
      />
    </>
  );
}

/* ------------------------------------------------------------------ app address and daily summary */

function General({ appUrl, summary, channels }: { appUrl: string; summary: { enabled: boolean; time: string; channels: ChannelKind[]; last: LastResult | null }; channels: Channel[] }) {
  const update = useUpdateNotifySettings();
  // Apart from the rest, so that each knows whether its own save is still on its way.
  const timeWrite = useUpdateNotifySettings();
  const channelsWrite = useUpdateNotifySettings();
  const testSummary = useTestSummary();
  const now = useNow(10_000);
  const [url, setUrl] = useState(appUrl);
  const [urlError, setUrlError] = useState<string | undefined>();
  useEffect(() => setUrl(appUrl), [appUrl]);
  const here = typeof window === "undefined" ? "" : window.location.origin;

  const patch = (p: Parameters<typeof update.mutate>[0], ok?: string, write = update) =>
    write.mutate(p, {
      onSuccess: () => {
        setUrlError(undefined);
        if (ok) toast(ok, { tone: "ok" });
      },
      onError: (e) => {
        if (e instanceof ApiError && e.errors?.appUrl) setUrlError(e.errors.appUrl);
        toast("Could not save", { tone: "error", detail: errorMessage(e) });
      },
    });

  const commitUrl = () => {
    if (url.trim().replace(/\/+$/, "") !== appUrl) patch({ appUrl: url }, url ? "App address saved" : "Links turned off");
  };

  const ready = channels.filter((c) => !c.missing.length);
  // As tapped, ahead of the answer: a second tap must add to the first, not replace it.
  const picked = (channelsWrite.isPending && channelsWrite.variables.summary?.channels) || summary.channels;
  const toggleChannel = (k: ChannelKind) =>
    patch({ summary: { channels: picked.includes(k) ? picked.filter((x) => x !== k) : [...picked, k] } }, undefined, channelsWrite);
  const sendNow = () =>
    testSummary.mutate(undefined, {
      onSuccess: (r) =>
        toast(r.failed.length ? "Summary sent, with failures" : "Summary sent", {
          tone: r.failed.length ? "error" : "ok",
          detail: r.failed.length ? r.failed.map((f) => `${f.kind}: ${f.detail}`).join(", ") : `To ${r.sent.join(", ")}.`,
        }),
      onError: (e) => toast("Summary not sent", { tone: "error", detail: errorMessage(e) }),
    });
  const summaryLine = lastLine(summary.last, now);

  return (
    <Card>
      <div className="space-y-4">
        <TextField
          label="App address"
          value={url}
          onChange={(v) => {
            setUrl(v);
            setUrlError(undefined);
          }}
          onBlur={commitUrl}
          onEnter={commitUrl}
          placeholder="https://pve.example.com"
          error={urlError}
          hint="Messages link to the alert at this address. Empty: no links."
          mono
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          trailing={
            !url && here ? (
              <button type="button" className="h-touch px-2 text-13 font-medium text-accent" onClick={() => (setUrl(here), patch({ appUrl: here }, "App address saved"))}>
                Use this one
              </button>
            ) : undefined
          }
        />
        <div className="border-t border-line pt-2">
          <Switch
            label="Daily summary"
            description="One message a day: 'All good', or the open alerts, failed backups, storage filling up within 14 days and disk warnings per host."
            checked={summary.enabled}
            onChange={(v) => patch({ summary: { enabled: v } })}
          />
          {summary.enabled && (
            <div className="space-y-3 pb-1 pt-1">
              <TimeField
                label="Time"
                value={summary.time}
                saving={timeWrite.isPending}
                onSave={(time) => patch({ summary: { time } }, undefined, timeWrite)}
                hint="In the server's time zone."
                className="max-w-40"
              />
              <div>
                <p className="mb-1.5 text-13 font-medium text-fg-2">Send to</p>
                {ready.length ? (
                  <div className="flex flex-wrap gap-2">
                    {ready.map((c) => (
                      <Chip key={c.kind} selected={picked.includes(c.kind)} onClick={() => toggleChannel(c.kind)} icon={ICONS[c.kind]}>
                        {c.name}
                      </Chip>
                    ))}
                  </div>
                ) : (
                  <p className="text-13 text-fg-2">Set up a channel below first.</p>
                )}
                {picked.some((k) => !channels.find((c) => c.kind === k)?.enabled) && (
                  <p className="mt-1.5 text-13 text-fg-3">A channel that is off gets no summary.</p>
                )}
              </div>
              <div className="flex items-center gap-3">
                <Button size="sm" variant="secondary" loading={testSummary.isPending} disabled={!picked.length} onClick={sendNow}>
                  Send one now
                </Button>
                {summaryLine && <span tabIndex={-1} className="min-w-0 flex-1 select-text text-13 text-fg-2">{summaryLine}</span>}
              </div>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ the section */

export function ChannelSettings() {
  const q = useChannels();
  const now = useNow(10_000);
  // The sheet keeps its channel while it closes, so it can animate out.
  const [sheet, setSheet] = useState<{ kind: ChannelKind; open: boolean } | null>(null);
  const d = q.data;

  if (!d && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!d) return <Skeleton className="h-64 w-full" />;
  const current = d.channels.find((c) => c.kind === sheet?.kind) ?? null;

  return (
    <div className="space-y-3">
      <p className="px-1 text-13 leading-relaxed text-fg-2">
        Sent by the server, so they arrive even when no browser has push turned on. Several can be on at once.
      </p>
      <Card pad="none">
        {d.channels.map((c) => {
          const s = statusOf(c, now);
          return (
            <ListRow
              key={c.kind}
              leading={<span className={c.enabled ? "text-accent" : "text-fg-3"}>{ICONS[c.kind]}</span>}
              title={c.name}
              subtitle={
                <span className="flex items-center gap-1.5">
                  <StatusDot tone={s.tone} />
                  <span className="truncate">{s.text}</span>
                </span>
              }
              chevron
              onClick={() => setSheet({ kind: c.kind, open: true })}
            />
          );
        })}
      </Card>
      <General appUrl={d.appUrl} summary={d.summary} channels={d.channels} />
      {current && sheet && <ChannelSheet channel={current} open={sheet.open} onClose={() => setSheet({ ...sheet, open: false })} />}
    </div>
  );
}
