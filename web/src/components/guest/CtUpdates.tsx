/** Package updates inside containers: the Node screen's section and a container's own card.
 *  Loaded lazily. */
import { ChevronDown, ChevronRight, ListRestart, RefreshCw, RotateCw, SquareTerminal } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import { checkAll, checkCt, ctSummary, updateSnapshotName, useCheckAll, useChecking, useCtList, useCtResult } from "../../lib/ct-updates.ts";
import type { CtContainer, CtPackage, CtResult } from "../../lib/ct-updates.ts";
import { formatRelative } from "../../lib/format.ts";
import { guestApi } from "../../lib/guest-queries.ts";
import { useNow } from "../../lib/hooks.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { waitForTask } from "../../lib/task-wait.ts";
import { isUpid, runTask } from "../../lib/tasks.ts";
import { armUpgrade } from "../../lib/upgrade.ts";
import { BottomSheet, Button, Card, ErrorState, Gap, Section, SkeletonRows, Switch } from "../ui/index.ts";
import { Notice } from "./shared.tsx";

/** Long lists show this many until asked for more. */
const SHOWN = 30;

const VM_NOTE = "Virtual machines are not covered: update a VM from inside it, for example in its console.";

function Tags({ r, restart = true }: { r: CtResult; restart?: boolean }) {
  return (
    <>
      {r.security > 0 && <span className="num rounded-full bg-warn-soft px-2 py-0.5 text-2xs font-medium text-warn">{r.security} security</span>}
      {restart && r.rebootRequired && (
        <span className="inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-2xs font-medium text-warn">
          <RotateCw size={11} aria-hidden />
          restart needed
        </span>
      )}
    </>
  );
}

function Packages({ list }: { list: CtPackage[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? list : list.slice(0, SHOWN);
  return (
    <>
      <ul className="divide-y divide-line rounded-control border border-line">
        {shown.map((p) => (
          <li key={p.name} className="row-cv px-3 py-2 desk:grid desk:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] desk:items-baseline desk:gap-3 desk:py-1 desk:[--row-h:26px]">
            <div className="flex items-baseline gap-2">
              <span tabIndex={-1} className="min-w-0 flex-1 select-text font-mono text-13 font-medium [overflow-wrap:anywhere]">
                {p.name}
              </span>
              {p.security && <span className="shrink-0 text-2xs font-medium text-warn">security</span>}
            </div>
            <div className="num font-mono text-xs [overflow-wrap:anywhere] text-fg-2">
              {p.from ? (
                <>
                  {p.from} <span className="text-fg-3">{"→"}</span> <span className="text-fg">{p.to}</span>
                </>
              ) : (
                <>
                  <span className="font-sans text-fg-3">new</span> <span className="text-fg">{p.to}</span>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
      {!all && list.length > SHOWN && (
        <Button full variant="ghost" onClick={() => setAll(true)}>
          Show all {list.length}
        </Button>
      )}
    </>
  );
}

interface CtProps {
  ct: CtContainer;
  node: string;
  /** Where the update terminal goes back to. */
  from: "node" | "guest";
}

function UpdateSheet({ ct, node, from, result, onClose }: CtProps & { result: CtResult; onClose: () => void }) {
  const me = useSession();
  const navigate = useNavigate();
  const gref = { node, type: "lxc" as const, vmid: ct.vmid };
  const feature = useQuery({
    queryKey: ["pve", "nodes", node, "lxc", ct.vmid, "feature", "snapshot"],
    queryFn: ({ signal }) => pve.get<{ hasFeature?: number | boolean }>(pvePath("nodes", node, "lxc", ct.vmid, "feature"), { feature: "snapshot" }, signal),
    staleTime: 0,
  });
  const cannot = feature.data !== undefined && !feature.data.hasFeature;
  const [snapshot, setSnapshot] = useState(true);
  const [without, setWithout] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** Closing the sheet or leaving the screen while the snapshot runs calls the update off. */
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const close = () => {
    closed.current = true;
    onClose();
  };
  const block = mutationBlock(me, ct.vmid);
  const ready = !feature.isPending && (!cannot || without);

  const start = async () => {
    if (busy || block || !ready) return;
    setError(undefined);
    if (snapshot && !cannot) {
      setBusy(true);
      try {
        const upid = await runTask(
          `Snapshot ${ct.name}`,
          () => pve.post<string>(guestApi(gref, "snapshot"), { snapname: updateSnapshotName(), description: "Before updating packages (PocketPVE)" }),
          { rethrow: true },
        );
        if (!isUpid(upid) || !(await waitForTask(upid))) throw new Error("The snapshot did not finish (see the task log)");
      } catch (e) {
        if (closed.current) return;
        setBusy(false);
        setError(`${errorMessage(e).replace(/[.\s]+$/, "")}. The update was not started.`);
        return;
      }
      if (closed.current) return;
    }
    armUpgrade(Date.now(), `ct:${ct.vmid}`);
    void navigate(`/console/ct-upgrade/${ct.vmid}${from === "node" ? "?from=node" : ""}`);
  };

  return (
    <BottomSheet
      open
      onClose={close}
      title={`Update ${ct.name}?`}
      subtitle={
        <span className="num">
          CT {ct.vmid}<Gap />{result.packages.length} {result.packages.length === 1 ? "package" : "packages"}
          {result.security ? `, ${result.security} security` : ""}
        </span>
      }
      footer={
        <div className="flex gap-3">
          <Button full onClick={close}>
            Cancel
          </Button>
          <Button full variant="primary" loading={busy} disabled={!!block || !ready} onClick={() => void start()}>
            {busy ? "Snapshot…" : "Open terminal"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 pb-1 text-sm text-fg-2">
        {block && <Notice tone="blocked">{block}</Notice>}
        <p>
          <span className="font-mono text-fg">apt-get dist-upgrade</span> starts in a terminal inside the container and asks before it changes
          anything. Keep the screen open until it says it finished: leaving it or losing the connection interrupts the update and can leave
          packages half installed.
        </p>
        {result.removed.length > 0 && (
          <Notice tone="warn">
            This upgrade removes: <span className="font-mono [overflow-wrap:anywhere]">{result.removed.join(", ")}</span>
          </Notice>
        )}
        {feature.isPending ? (
          <p className="text-13 text-fg-3">Checking whether this container can take a snapshot…</p>
        ) : cannot ? (
          <>
            <Notice tone="warn">
              This container&apos;s storage cannot take snapshots, so there is nothing to roll back to. Make a backup first (the Backups tab of the
              container).
            </Notice>
            <Button full to={`/guests/lxc/${ct.vmid}?tab=backups`}>
              Go to backups
            </Button>
            <Switch label="Update without a snapshot" checked={without} onChange={setWithout} />
          </>
        ) : (
          <Switch
            label="Take a snapshot first"
            description={snapshot ? "The update starts once the snapshot is done." : "Without one there is nothing to roll back to."}
            checked={snapshot}
            disabled={busy}
            onChange={setSnapshot}
          />
        )}
        {error && <Notice tone="warn" copyable>{error}</Notice>}
      </div>
    </BottomSheet>
  );
}

/** Everything about one container's updates, with its two buttons. */
export function Detail({ ct, node, from, q }: CtProps & { q: ReturnType<typeof useCtResult> }) {
  const me = useSession();
  const checking = useChecking().has(ct.vmid);
  const now = useNow(30_000);
  const [sheet, setSheet] = useState(false);
  const r = q.data?.result;
  const block = mutationBlock(me, ct.vmid);
  const canUpdate = !!me?.features.upgrade;
  const unsupported = r?.status === "unsupported";
  const installable = r?.status === "ok" && r.packages.length > 0;

  if (!r) {
    return q.isError ? (
      <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} className="py-4" />
    ) : (
      <SkeletonRows count={2} />
    );
  }
  return (
    <div className="space-y-3">
      {unsupported ? (
        <p className="text-13 text-fg-2">Only Debian and Ubuntu containers are supported (apt).</p>
      ) : (
        <p className="num text-13 text-fg-3">
          {r.listsAt ? <>Package lists from {formatRelative(r.listsAt, Math.max(now, r.readAt))}<Gap /></> : null}read {formatRelative(r.readAt, Math.max(now, r.readAt))}
        </p>
      )}
      {r.rebootRequired && <Notice tone="warn">A restart of the container is needed to finish an earlier update.</Notice>}
      {r.error && <Notice tone="warn" copyable>{r.error}</Notice>}
      {r.warning && <Notice tone="warn" copyable>{r.warning}</Notice>}
      {r.status === "no-lists" && <p className="text-13 text-fg-2">This container has no package lists yet. Check for updates to fetch them.</p>}
      {!unsupported && (
        <>
          <div className="flex gap-2.5">
            <Button full className="desk:w-auto" icon={<RefreshCw size={17} aria-hidden />} loading={checking} disabled={!!block} onClick={() => void checkCt(ct.vmid)}>
              Check for updates
            </Button>
            <Button variant={installable ? "primary" : "secondary"} disabled={!!block || !canUpdate || checking || !installable} onClick={() => setSheet(true)}>
              Update…
            </Button>
          </div>
          {block ? (
            <p className="text-13 leading-snug text-warn">{block}</p>
          ) : !canUpdate ? (
            <p className="text-13 leading-snug text-fg-3">Updating from here needs python3 on the PocketPVE machine.</p>
          ) : null}
        </>
      )}
      {r.packages.length > 0 && <Packages list={r.packages} />}
      {r.held.length > 0 && (
        <p tabIndex={-1} className="select-text text-13 text-fg-2 [overflow-wrap:anywhere]">
          Held back: <span className="font-mono">{r.held.join(", ")}</span>
        </p>
      )}
      {sheet && <UpdateSheet ct={ct} node={node} from={from} result={r} onClose={() => setSheet(false)} />}
    </div>
  );
}

function Row({ ct, node, seed }: { ct: CtContainer; node: string; seed: CtResult | null }) {
  const [open, setOpen] = useState(false);
  const q = useCtResult(ct.vmid, true, seed);
  const checking = useChecking().has(ct.vmid);
  const r = q.data?.result;
  return (
    <div className="border-t border-line first:border-t-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="pressable flex min-h-13 w-full items-center gap-3 px-gutter py-2 text-left">
        {open ? <ChevronDown size={18} className="shrink-0 text-fg-3" aria-hidden /> : <ChevronRight size={18} className="shrink-0 text-fg-3" aria-hidden />}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-15 font-medium">
            {ct.name} <span className="num text-xs font-normal text-fg-3">CT {ct.vmid}</span>
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="num text-13 text-fg-2">{checking ? "Checking…" : r ? ctSummary(r) : q.isError ? "Could not read" : "Reading…"}</span>
            {r && <Tags r={r} />}
            {ct.protected && <span className="text-2xs text-fg-3">protected</span>}
          </span>
        </span>
      </button>
      {open && (
        <div className="px-gutter pb-3">
          <Detail ct={ct} node={node} from="node" q={q} />
        </div>
      )}
    </div>
  );
}

const NEEDS_SSH = "Set SSH_TARGET to see and install package updates inside containers from here.";

/** The Node screen's Updates tab: one row per running container of the SSH node. */
export function CtUpdatesSection({ node }: { node: string }) {
  const me = useSession();
  const enabled = !!me?.features.ctUpdates;
  const list = useCtList(enabled);
  const all = useCheckAll();
  const data = list.data;
  const here = data?.node === node;
  const checkable = here ? data.containers.filter((c) => !c.protected) : [];
  const readOnly = !!me?.readOnly;

  return (
    <Section title="Updates in containers">
      <Card pad="none">
        {!enabled ? (
          <p className="p-gutter text-13 leading-snug text-fg-2">{NEEDS_SSH}</p>
        ) : !data ? (
          list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} retrying={list.isFetching} className="py-4" />
          ) : (
            <SkeletonRows count={3} />
          )
        ) : !data.available ? (
          <p className="p-gutter text-13 leading-snug text-fg-2">
            {data.reason === "no-ssh" ? NEEDS_SSH : "Proxmox did not say which node SSH_TARGET reaches, so containers cannot be read."}
          </p>
        ) : !here ? (
          <p className="p-gutter text-13 leading-snug text-fg-2">
            This works over SSH, which only reaches <span className="font-mono">{data.node}</span>. Containers on{" "}
            <span className="font-mono">{node}</span> are not covered.
          </p>
        ) : data.containers.length === 0 ? (
          <p className="p-gutter text-13 text-fg-2">No container is running on this node.</p>
        ) : (
          <>
            <div className="border-b border-line p-gutter">
              <Button
                full
                icon={<ListRestart size={17} aria-hidden />}
                loading={!!all}
                disabled={readOnly || checkable.length === 0}
                onClick={() => void checkAll(checkable.map((c) => c.vmid))}
              >
                Check all for updates
              </Button>
              {all && (
                <p role="status" className="num mt-2 text-13 text-fg-2">
                  Checked {all.done} of {all.total}
                </p>
              )}
              {readOnly && <p className="mt-2 text-13 text-warn">{mutationBlock(me)}</p>}
            </div>
            {data.containers.map((c) => (
              <Row key={c.vmid} ct={c} node={node} seed={c.result} />
            ))}
          </>
        )}
      </Card>
      <p className="mt-2 px-1 text-13 leading-snug text-fg-3">{VM_NOTE}</p>
    </Section>
  );
}

function Own({ ct, node }: { ct: CtContainer; node: string }) {
  const q = useCtResult(ct.vmid, true);
  const r = q.data?.result;
  return (
    <>
      {r && r.status !== "unsupported" && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="num text-17 font-semibold">{ctSummary(r)}</span>
          {/* The notice below says a restart is needed. */}
          <Tags r={r} restart={false} />
        </div>
      )}
      <Detail ct={ct} node={node} from="guest" q={q} />
    </>
  );
}

/** A guest's own screen. `node` and `running` are the guest's. */
export function GuestUpdates({ vmid, name, node, running, type }: { vmid: number; name: string; node: string; running: boolean; type: "lxc" | "qemu" }) {
  const me = useSession();
  const enabled = !!me?.features.ctUpdates && type === "lxc" && running;
  const list = useCtList(enabled);
  const data = list.data;
  const here = data?.node === node;
  const why =
    type === "qemu"
      ? "PocketPVE only shows updates for containers. Update this VM from inside it, for example in its console."
      : !me?.features.ctUpdates
        ? NEEDS_SSH
        : !running
          ? "Start the container to see its updates."
          : data && !data.available
            ? "Proxmox did not say which node SSH_TARGET reaches, so containers cannot be read."
            : data && !here
              ? `This works over SSH, which only reaches ${data.node}. Containers on ${node} are not covered.`
              : undefined;
  return (
    <Section title="Updates">
      <Card>
        {why ? (
          <p className="text-13 leading-snug text-fg-2">{why}</p>
        ) : !data ? (
          list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} retrying={list.isFetching} className="py-4" />
          ) : (
            <SkeletonRows count={2} />
          )
        ) : (
          <Own ct={{ vmid, name, protected: !!me?.protectedVmids.includes(vmid) }} node={node} />
        )}
      </Card>
    </Section>
  );
}
