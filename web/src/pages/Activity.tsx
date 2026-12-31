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
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useDebouncedUrlParam, useUrlParam } from "../components/node/url.ts";
import {
  BottomSheet,
  Button,
  Card,
  Chip,
  DataTable,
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
import { useDesk } from "../lib/media.ts";
import { saveBlob } from "../lib/save-blob.ts";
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
    saveBlob(blob, name);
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

const guestText = (g: NonNullable<ActivityEvent["guest"]>) => g.name?.trim() || `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}`;

/** The log at `desk:`: one line per event under day headings, until a column heading sorts it. */
function ActivityTable({ events, showHost, nowMs, onOpen }: { events: ActivityEvent[] | undefined; showHost: boolean; nowMs: number; onOpen: (e: ActivityEvent) => void }) {
  return (
    <DataTable
      label="Activity log"
      rows={events}
      skeleton={14}
      rowKey={(e) => String(e.id)}
      onOpen={onOpen}
      group={(e) => dayLabel(e.ts, nowMs)}
      columns={[
        {
          key: "what",
          label: "What",
          sort: (e) => e.summary,
          render: (e) => (
            <span className="flex items-center gap-2.5">
              <span className={cx("flex shrink-0 [&>svg]:size-4", e.ok ? "text-fg-2" : "text-err")} title={KIND_LABEL[e.kind]}>
                {KIND_ICON[e.kind] ?? <History aria-hidden />}
              </span>
              <span className="truncate" title={e.summary}>{e.summary}</span>
            </span>
          ),
        },
        ...(showHost ? [{ key: "host", label: "Host", className: "w-20", sort: (e: ActivityEvent) => e.hostName ?? e.host, render: (e: ActivityEvent) => e.hostName ?? e.host }] : []),
        { key: "guest", label: "Guest", className: "w-28 @5xl:w-36", sort: (e) => e.guest && guestText(e.guest), render: (e) => e.guest && guestText(e.guest) },
        { key: "by", label: "By", className: "w-32 @5xl:w-40", sort: who, render: who },
        {
          key: "result",
          label: "Result",
          className: "w-24",
          sort: (e) => (e.ok ? 1 : 0),
          render: (e) => (e.ok ? <span className="text-fg-3">OK</span> : <span className="font-medium text-err" title={e.error}>Failed</span>),
        },
        { key: "time", label: "Time", align: "right", className: "w-24", sort: (e) => e.ts, render: (e) => formatClock(e.ts / 1000) },
      ]}
    />
  );
}

function ActivitySheet({ event: e, open, onClose }: { event: ActivityEvent | null; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const hostId = useHostId();
  const me = useSession();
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
      desktopMode="drawer"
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
  const desk = useDesk();
  const [params, setParams] = useSearchParams();
  const kindParam = params.get("kind");
  const kind = isActivityKind(kindParam) ? kindParam : undefined;
  const hosts = me?.hosts ?? [];
  const hostParam = params.get("host") ?? "";
  const host = hosts.some((h) => h.id === hostParam) ? hostParam : "";
  // In the URL, so that Back from a task finds it again; it gets there once typing pauses.
  const [search, setSearch, flushSearch] = useDebouncedUrlParam("q");
  const q = (params.get("q") ?? "").trim();
  const [, setKind] = useUrlParam<string>("kind", "");
  const [, setHost] = useUrlParam<string>("host", "");
  // The event stays set while the sheet animates closed.
  const [shown, setShown] = useState<ActivityEvent | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const openEvent = useCallback((e: ActivityEvent) => {
    setShown(e);
    setSheetOpen(true);
  }, []);
  const nowMs = useNow(60_000);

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
        !enabled ? undefined : desk ? (
          <Button size="sm" icon={<Download size={16} aria-hidden />} onClick={() => void downloadExport()}>
            Download log
          </Button>
        ) : (
          <IconButton
            label="Download the activity log"
            icon={<Download size={20} aria-hidden />}
            onClick={() => void downloadExport()}
          />
        )
      }
      toolbar={
        // At desk, search and filters are one line: the kinds are chips where they fit, else a list.
        <div className="desk:@container">
          <div className="space-y-2 pb-2 pt-0.5 desk:flex desk:items-center desk:gap-3 desk:space-y-0 desk:px-gutter">
            <div className="flex items-center gap-2 px-gutter desk:px-0">
              <SearchInput value={search} onChange={setSearch} onBlur={flushSearch} placeholder="Search" className="min-w-0 flex-1 desk:w-56 desk:flex-none" />
              {hosts.length > 1 && (
                <Select
                  compact
                  label="Host"
                  className="w-32 shrink-0"
                  value={host}
                  onChange={(v) => setHost(v)}
                  options={[{ value: "", label: "All hosts" }, ...hosts.map((h) => ({ value: h.id, label: h.name }))]}
                />
              )}
              <Select
                compact
                label="Kind"
                className="hidden w-36 shrink-0 desk:@max-[66rem]:block"
                value={kind ?? ""}
                onChange={(v) => setKind(v)}
                options={[{ value: "", label: "All kinds" }, ...ACTIVITY_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))]}
              />
            </div>
            <div className="no-scrollbar -my-1 flex items-center gap-2 overflow-x-auto px-gutter py-1 desk:min-w-0 desk:px-0 desk:@max-[66rem]:hidden">
              <Chip selected={!kind} onClick={() => setKind("")}>
                All
              </Chip>
              {ACTIVITY_KINDS.map((k) => (
                <Chip key={k} selected={kind === k} onClick={() => setKind(kind === k ? "" : k)}>
                  {KIND_LABEL[k]}
                </Chip>
              ))}
            </div>
          </div>
        </div>
      }
    >
      {!pages ? (
        query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : desk ? (
          <div className="px-gutter pt-3">
            <ActivityTable events={undefined} showHost={hosts.length > 1} nowMs={nowMs} onOpen={openEvent} />
          </div>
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
          {desk && (
            <div className="px-gutter pt-3">
              <ActivityTable events={events} showHost={hosts.length > 1 && !host} nowMs={nowMs} onOpen={openEvent} />
            </div>
          )}
          {!desk && days.map((day) => (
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
              <Button variant="secondary" full className="desk:w-auto desk:px-6" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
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
