/**
 * Settings > Notifications > Outage ping: a URL the server requests after every alert check,
 * so an outside service can tell when this server (or its host) stops. The URL is write-only.
 */
import { HeartPulse, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { useChannels, useTestPing, useUpdatePing, type Channels } from "../../lib/channels.ts";
import { useNow } from "../../lib/hooks.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, Card, ErrorState, ListRow, Skeleton, StatusDot, Switch } from "../ui/index.ts";
import { lastLine, SecretField } from "./Channels.tsx";

type Ping = Channels["ping"];

function statusOf(p: Ping, now: number): { tone: "ok" | "err" | "off"; text: string } {
  if (!p.enabled) return { tone: "off", text: p.urlSet ? "Off" : "Not set up" };
  const line = lastLine(p.last, now);
  if (p.last && !p.last.ok) return { tone: "err", text: line! };
  return { tone: "ok", text: line ? `On · ${line[0]!.toLowerCase()}${line.slice(1)}` : "On · nothing sent yet" };
}

function PingSheet({ ping, open, onClose }: { ping: Ping; open: boolean; onClose: () => void }) {
  const update = useUpdatePing();
  const test = useTestPing();
  const now = useNow(10_000);
  const [enabled, setEnabled] = useState(ping.enabled);
  const [lan, setLan] = useState(ping.lan);
  const [url, setUrl] = useState<string | null | undefined>();
  const [error, setError] = useState<string | undefined>();

  // A fresh form each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    setEnabled(ping.enabled);
    setLan(ping.lan);
    setUrl(undefined);
    setError(undefined);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- only on open, not on each refetch

  const newUrl = url === null || (typeof url === "string" && url.trim() !== "");
  const dirty = enabled !== ping.enabled || lan !== ping.lan || newUrl;
  const busy = update.isPending || test.isPending;

  const save = async (): Promise<boolean> => {
    if (!dirty) return true;
    try {
      // Clearing the URL turns the ping off too.
      await update.mutateAsync({ lan, enabled: url === null ? false : enabled, ...(newUrl ? { url } : {}) });
      if (url === null) setEnabled(false);
      setUrl(undefined);
      setError(undefined);
      return true;
    } catch (e) {
      if (e instanceof ApiError) setError(e.errors?.url);
      toast("Could not save", { tone: "error", detail: errorMessage(e) });
      return false;
    }
  };
  const onSave = async () => {
    if (await save()) {
      toast("Outage ping saved", { tone: "ok" });
      onClose();
    }
  };
  const onTest = async () => {
    if (!(await save())) return;
    try {
      await test.mutateAsync();
      toast("Ping sent", { tone: "ok", detail: import.meta.env.VITE_DEMO ? "In the demo nothing really leaves the browser." : "The service should show it now." });
    } catch (e) {
      toast("Test failed", { tone: "error", detail: errorMessage(e) });
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title="Outage ping"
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
        <p className="text-13 leading-relaxed text-fg-2">
          PocketPVE requests this URL after each alert check, about once a minute. Set the service to alert you when the pings
          stop.
        </p>
        <Switch
          label="Send the ping"
          description={lastLine(ping.last, now) ?? "Nothing sent yet. Send test works while this is off."}
          checked={enabled}
          onChange={setEnabled}
        />
        <SecretField
          label="Ping URL"
          isSet={ping.urlSet}
          edit={url}
          onEdit={(v) => {
            setUrl(v);
            setError(undefined);
          }}
          error={error}
          hint={ping.target ? `Saved for ${ping.target}` : "From healthchecks.io, an Uptime Kuma push monitor or similar."}
        />
        <Switch label="On my LAN" description="Allows http:// to a private address (192.168.x, 10.x, Tailscale). Off: https:// only." checked={lan} onChange={setLan} />
      </div>
    </BottomSheet>
  );
}

export function PingSettings() {
  const q = useChannels();
  const now = useNow(10_000);
  const [open, setOpen] = useState(false);
  const ping = q.data?.ping;

  if (!ping && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!ping) return <Skeleton className="h-14 w-full" />;
  const s = statusOf(ping, now);

  return (
    <div className="space-y-3">
      <p className="px-1 text-13 leading-relaxed text-fg-2">
        If this host dies, PocketPVE cannot tell you. A service that runs somewhere else can, when the pings stop.
      </p>
      <Card pad="none">
        <ListRow
          leading={<HeartPulse size={18} className={ping.enabled ? "text-accent" : "text-fg-3"} aria-hidden />}
          title="Ping an outside monitor"
          subtitle={
            <span className="flex items-center gap-1.5">
              <StatusDot tone={s.tone} />
              <span className="truncate">{s.text}</span>
            </span>
          }
          chevron
          onClick={() => setOpen(true)}
        />
      </Card>
      <PingSheet ping={ping} open={open} onClose={() => setOpen(false)} />
    </div>
  );
}
