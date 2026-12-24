import {
  Bell,
  Bot,
  Download,
  History,
  KeyRound,
  ListChecks,
  Power,
  SlidersHorizontal,
  SquareTerminal,
  Archive,
  Wrench,
} from "lucide-react";
import { useCallback, useDeferredValue, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import {
  BottomSheet,
  Button,
  Card,
  Chip,
  EmptyState,
  ErrorState,
  Gap,
  IconButton,
  KeyValue,
  ListRow,
  Page,
  SearchInput,
  Select,
  SkeletonRows,
  StatusBadge,
} from "../components/ui/index.ts";
import { formatClock } from "../components/tasks/TaskRow.tsx";
import {
  ACTIVITY_KINDS,
  FIELD_LABEL,
  KIND_LABEL,
  dayLabel,
  groupByDay,
  isActivityKind,
  useActivity,
  type ActivityEvent,
  type ActivityKind,
} from "../lib/activity.ts";
import { apiFetch, errorMessage } from "../lib/api.ts";
import { openAlertUrl } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";
import { useNow } from "../lib/hooks.ts";
import { useHostId } from "../lib/host.ts";
import { useSession } from "../lib/queries.ts";
import { toast } from "../lib/toast.ts";

/** Saves the JSON Lines export. Fetched rather than navigated to, so an error (session gone,
 *  log off) becomes a toast instead of replacing the app with a JSON page. */
async function downloadExport(): Promise<void> {
  try {
    // The server takes it as the owner's activity (for the app lock) only with this header.
    const res = await apiFetch("/api/activity/export", { credentials: "same-origin", headers: { "X-Requested-With": "pocketpve" } });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new Error(body?.message ?? `Request failed (${res.status})`);
    }
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "pocketpve-activity.jsonl";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    toast("Could not download the activity log", { tone: "error", detail: errorMessage(e) });
  }
}

const KIND_ICON: Record<ActivityKind, ReactNode> = {
  power: <Power size={18} aria-hidden />,
  config: <Wrench size={18} aria-hidden />,
  backup: <Archive size={18} aria-hidden />,
  console: <SquareTerminal size={18} aria-hidden />,
  auth: <KeyRound size={18} aria-hidden />,
  settings: <SlidersHorizontal size={18} aria-hidden />,
  alert: <Bell size={18} aria-hidden />,
  agent: <Bot size={18} aria-hidden />,
};

function KindIcon({ event }: { event: ActivityEvent }) {
  return (
    <span
      className={cx(
        "flex size-9 items-center justify-center rounded-full",
        event.ok ? "bg-surface-3 text-fg-2" : "bg-err-soft text-err",
      )}
    >
      {KIND_ICON[event.kind] ?? <History size={18} aria-hidden />}
    </span>
  );
}

function GroupHeader({ children }: { children: string }) {
  return (
    <h2 className="px-gutter pb-1.5 pt-4 text-13 font-semibold text-fg-2">{children}</h2>
  );
}

/** More rows than the first screen of a tall window holds: these are laid out at once. */
const EAGER_ROWS = 30;

const LIST_CARD = "rounded-none border-x-0 sm:mx-gutter sm:rounded-card sm:border-x";

/** The session id is left to the detail sheet. */
const who = (e: ActivityEvent) => (e.agent ? `Agent “${e.agent}”` : e.device);

/** Rows further down are skipped until scrolled to (`row-cv`) and guess their height meanwhile,
 *  which would move what is on screen: a summary takes one or two lines. */
function ActivityRow({ event, eager, onOpen }: { event: ActivityEvent; eager: boolean; onOpen: (e: ActivityEvent) => void }) {
  return (
    <ListRow
      {...(eager ? {} : { className: "row-cv" })}
      onClick={() => onOpen(event)}
      leading={<KindIcon event={event} />}
      title={<span className="whitespace-normal [overflow-wrap:anywhere] line-clamp-2">{event.summary}</span>}
      subtitle={
        event.ok ? (
          who(event)
        ) : (
          <>
            <span className="font-medium text-err">Failed</span>
            {who(event) && <><Gap />{who(event)}</>}
          </>
        )
      }
      trailing={<span className="num text-13 text-fg-2">{formatClock(event.ts / 1000)}</span>}
      align="start"
    />
  );
}

function ActivitySheet({ event, open, onClose }: { event: ActivityEvent | null; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const hostId = useHostId();
  const me = useSession();
  const e = event;
  const sameHost = !e?.host || e.host === (hostId ?? me?.hosts?.[0]?.id);
  const openTask = () => {
    if (!e?.upid) return;
    onClose();
    const path = `/tasks/${encodeURIComponent(e.upid)}`;
    // A task of another host: switch to it first, as an alert link does.
    openAlertUrl(sameHost || !e.host ? path : `${path}?host=${encodeURIComponent(e.host)}`, (p) => void navigate(p));
  };
  const when = e ? new Date(e.ts) : null;
  return (
    <BottomSheet
      open={open && e !== null}
      onClose={onClose}
      title={e ? (KIND_LABEL[e.kind] ?? "Activity") : undefined}
      subtitle={when ? when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }) : undefined}
      pad="none"
      footer={
        e?.upid ? (
          <Button full variant="primary" icon={<ListChecks size={18} aria-hidden />} onClick={openTask}>
            {sameHost ? "Open Proxmox task" : `Open task on ${e.hostName ?? e.host}`}
          </Button>
        ) : undefined
      }
    >
      {e && <p className="px-gutter pb-3 pt-1 text-15 font-medium leading-snug [overflow-wrap:anywhere]">{e.summary}</p>}
      {e && (
        <KeyValue
          className="border-y border-line"
          items={[
            {
              label: "Result",
              value: <StatusBadge tone={e.ok ? "ok" : "err"} label={e.ok ? "OK" : e.status ? `failed (${e.status})` : "failed"} />,
            },
            e.error ? { label: "Error", value: e.error, wrap: true } : null,
            { label: "Kind", value: KIND_LABEL[e.kind] ?? e.kind },
            { label: "Action", value: e.action, mono: true },
            e.hostName || e.host ? { label: "Host", value: e.hostName ?? e.host } : null,
            e.node ? { label: "Node", value: e.node, mono: true } : null,
            e.guest
              ? { label: "Guest", value: `${e.guest.type === "qemu" ? "VM" : "CT"} ${e.guest.vmid}${e.guest.name ? ` ${e.guest.name}` : ""}` }
              : null,
            e.method && e.path ? { label: "Request", value: `${e.method} ${e.path}`, mono: true, wrap: true } : null,
            ...Object.entries(e.fields ?? {}).map(([k, v]) => ({
              label: FIELD_LABEL[k] ?? k,
              value: String(v),
              wrap: true,
            })),
            e.durationS !== undefined ? { label: "Open for", value: `${e.durationS} s` } : null,
            e.upid ? { label: "Task", value: e.upid, mono: true, wrap: true } : null,
            e.agent ? { label: "Agent token", value: e.agent } : null,
            { label: "Device", value: e.device },
            e.session ? { label: "Session", value: e.session, mono: true } : null,
            e.ip ? { label: "Address", value: e.ip, mono: true } : null,
          ]}
        />
      )}
    </BottomSheet>
  );
}

export default function Activity() {
  const me = useSession();
  const [params, setParams] = useSearchParams();
  const kindParam = params.get("kind");
  const kind = isActivityKind(kindParam) ? kindParam : undefined;
  const hosts = me?.hosts ?? [];
  const hostParam = params.get("host") ?? "";
  const host = hosts.some((h) => h.id === hostParam) ? hostParam : "";
  const [search, setSearch] = useState("");
  const q = useDeferredValue(search.trim());
  // The event stays set while the sheet animates closed.
  const [shown, setShown] = useState<ActivityEvent | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const openEvent = useCallback((e: ActivityEvent) => {
    setShown(e);
    setSheetOpen(true);
  }, []);
  const nowMs = useNow(60_000);

  const setParam = useCallback(
    (key: string, value: string | undefined) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true, preventScrollReset: true },
      ),
    [setParams],
  );

  const query = useActivity({ host: host || undefined, kind, q: q || undefined });
  const pages = query.data?.pages;
  const enabled = pages?.[0]?.enabled ?? true;
  const events = useMemo(() => pages?.flatMap((p) => p.events) ?? [], [pages]);
  const days = useMemo(() => groupByDay(events), [events]);
  const eager = new Set(events.slice(0, EAGER_ROWS).map((e) => e.id));
  const filtered = !!kind || !!host || !!q;

  return (
    <Page
      title="Activity"
      back="/settings"
      inSidebar
      flush
      desk
      actions={
        enabled ? (
          <IconButton
            label="Download the activity log"
            icon={<Download size={20} aria-hidden />}
            onClick={() => void downloadExport()}
          />
        ) : undefined
      }
      toolbar={
        <div className="space-y-2 pb-2 pt-0.5">
          <div className="flex items-center gap-2 px-gutter">
            <SearchInput value={search} onChange={setSearch} placeholder="Search" className="min-w-0 flex-1" />
            {hosts.length > 1 && (
              <Select
                compact
                label="Host"
                className="w-32 shrink-0"
                value={host}
                onChange={(v) => setParam("host", v || undefined)}
                options={[{ value: "", label: "All hosts" }, ...hosts.map((h) => ({ value: h.id, label: h.name }))]}
              />
            )}
          </div>
          <div className="no-scrollbar -my-1 flex items-center gap-2 overflow-x-auto px-gutter py-1">
            <Chip selected={!kind} onClick={() => setParam("kind", undefined)}>
              All
            </Chip>
            {ACTIVITY_KINDS.map((k) => (
              <Chip key={k} selected={kind === k} onClick={() => setParam("kind", kind === k ? undefined : k)}>
                {KIND_LABEL[k]}
              </Chip>
            ))}
          </div>
        </div>
      }
    >
      {!pages ? (
        query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          // Under a heading, as the loaded list is.
          <section>
            <GroupHeader>{"\u00a0"}</GroupHeader>
            <Card pad="none" className={LIST_CARD}>
              <SkeletonRows count={8} />
            </Card>
          </section>
        )
      ) : !enabled ? (
        <EmptyState
          icon={<History size={22} aria-hidden />}
          title="The activity log is off"
          description="The server runs with ACTIVITY_LOG=0, so nothing is recorded."
        />
      ) : events.length === 0 ? (
        <EmptyState
          icon={<History size={22} aria-hidden />}
          title={filtered ? "Nothing matches" : "No activity yet"}
          description={filtered ? undefined : "Power actions, changes, consoles and sign-ins show up here."}
          action={
            filtered ? (
              <Button
                onClick={() => {
                  setSearch("");
                  setParams({}, { replace: true, preventScrollReset: true });
                }}
              >
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {days.map((day) => (
            <section key={day.key} aria-label={dayLabel(day.first, nowMs)}>
              <GroupHeader>{dayLabel(day.first, nowMs)}</GroupHeader>
              <Card pad="none" className={LIST_CARD}>
                {day.events.map((e) => (
                  <ActivityRow key={e.id} event={e} eager={eager.has(e.id)} onOpen={openEvent} />
                ))}
              </Card>
            </section>
          ))}
          <div className="space-y-2 px-gutter pt-4 text-center">
            {query.hasNextPage ? (
              <Button variant="secondary" full loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                Load older activity
              </Button>
            ) : (
              <p className="text-xs text-fg-3">End of the activity log</p>
            )}
            {query.isFetchNextPageError ? <p tabIndex={-1} className="select-text text-xs text-err">{errorMessage(query.error)}</p> : null}
          </div>
        </>
      )}
      <ActivitySheet event={shown} open={sheetOpen} onClose={() => setSheetOpen(false)} />
    </Page>
  );
}
