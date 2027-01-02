import { ChevronDown, ChevronRight, PackageCheck, RefreshCw, ScrollText, SquareTerminal, TriangleAlert } from "lucide-react";
import { lazy, Suspense, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { pve, pvePath } from "../../lib/api.ts";
import { changelogView, upgradeSummary, useAptChangelog, useAptUpdates, useAptVersions } from "../../lib/node-queries.ts";
import { nodeQuery } from "../../lib/cluster.ts";
import { useCtList } from "../../lib/ct-updates.ts";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { useDesk } from "../../lib/media.ts";
import type { AptPackage } from "../../lib/node-queries.ts";
import { mutationBlock, useRebootRequired, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { armUpgrade } from "../../lib/upgrade.ts";
import { After, BottomSheet, Button, Card, ConfirmSheet, DataTable, ErrorState, Freshness, Section, Skeleton, SkeletonRows } from "../ui/index.ts";
import { RebootBanner } from "./RebootBanner.tsx";

const CtUpdatesSection = lazy(() => import("../guest/CtUpdates.tsx").then((m) => ({ default: m.CtUpdatesSection })));
const CtUpdatesTable = lazy(() => import("./CtUpdatesTable.tsx").then((m) => ({ default: m.CtUpdatesTable })));

export function PackageRow({ p, onOpen }: { p: AptPackage; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="row-cv pressable block [--row-h:80px] w-full px-gutter py-2.5 text-left"
    >
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 font-mono text-sm font-medium [overflow-wrap:anywhere]">{p.Package}</span>
        {p.Origin && <span className="shrink-0 text-2xs text-fg-3">{p.Origin}</span>}
        <ScrollText size={14} className="shrink-0 self-center text-fg-3" aria-hidden />
      </div>
      {p.Title && <div className="mt-0.5 truncate text-13 text-fg-2">{p.Title}</div>}
      <div className="num mt-1 font-mono text-xs [overflow-wrap:anywhere] text-fg-2">
        {p.OldVersion ? (
          <>
            {p.OldVersion} <span className="text-fg-3">{"→"}</span> <span className="text-fg">{p.Version}</span>
          </>
        ) : (
          <>
            <span className="font-sans text-fg-3">new</span> <span className="text-fg">{p.Version}</span>
          </>
        )}
      </div>
      <span className="sr-only">Changelog</span>
    </button>
  );
}

function Changelog({ node, p, onClose }: { node: string; p: AptPackage | undefined; onClose: () => void }) {
  const q = useAptChangelog(node, p?.Package, p?.Version);
  const view = useMemo(() => (typeof q.data === "string" ? changelogView(q.data, p?.OldVersion) : undefined), [q.data, p?.OldVersion]);
  return (
    <BottomSheet
      desktopMode="drawer"
      open={!!p}
      onClose={onClose}
      title={p?.Package ?? ""}
      subtitle={p ? <span className="font-mono">{p.OldVersion ? `${p.OldVersion} → ${p.Version ?? ""}` : p.Version}</span> : undefined}
    >
      <div className="pb-2">
        {!view ? (
          q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
          ) : (
            <div className="space-y-2 py-2" aria-label="Loading the changelog">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
              <p className="pt-1 text-13 text-fg-3">Proxmox fetches the changelog from the package repository; this can take a few seconds.</p>
            </div>
          )
        ) : view.error ? (
          <p tabIndex={-1} className="select-text py-2 text-sm text-fg-2">No changelog is available for this package ({view.error}).</p>
        ) : (
          <>
            {p?.OldVersion && view.hidden > 0 && (
              <p className="mb-2 text-13 text-fg-2">
                Changes since the installed version <span className="font-mono">{p.OldVersion}</span>:
              </p>
            )}
            {view.entries.map((e, i) => (
              <pre key={i} className="mb-3 whitespace-pre-wrap rounded-control bg-surface-2 p-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] text-fg">
                {e}
              </pre>
            ))}
            {view.hidden > 0 && (
              <p className="text-13 text-fg-3">
                <span className="num">{view.hidden}</span> older {view.hidden === 1 ? "release is" : "releases are"} not shown.
              </p>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}

function Versions({ node }: { node: string }) {
  const [open, setOpen] = useState(false);
  const versions = useAptVersions(node, open);
  return (
    <Section title="Installed versions">
      <Card pad="none">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="pressable flex min-h-13 w-full items-center gap-2 px-gutter py-2 text-left"
        >
          {open ? <ChevronDown size={18} className="text-fg-3" aria-hidden /> : <ChevronRight size={18} className="text-fg-3" aria-hidden />}
          <span className="flex-1 text-15 font-medium">Installed versions of the Proxmox packages</span>
        </button>
        {open &&
          (!versions.data ? (
            versions.isError ? (
              <ErrorState error={versions.error} onRetry={() => void versions.refetch()} retrying={versions.isFetching} />
            ) : (
              <SkeletonRows count={4} />
            )
          ) : (
            <dl className="divide-y divide-line desk:grid desk:grid-cols-2 desk:gap-x-6 desk:[&>*]:border-t desk:[&>*]:border-line">
              {versions.data.map((p, i) => (
                <div key={`${p.Package}-${i}`} className="row-cv flex items-baseline justify-between gap-4 px-gutter py-2">
                  <dt tabIndex={-1} className="min-w-0 select-text font-mono text-13 [overflow-wrap:anywhere]">
                    {p.Package}
                    {p.RunningKernel && <span className="block font-sans text-xs text-fg-3">running kernel {p.RunningKernel}</span>}
                  </dt>
                  <dd tabIndex={-1} className="num max-w-[50%] shrink-0 select-text text-right font-mono text-13 [overflow-wrap:anywhere] text-fg-2">
                    {p.CurrentState === "Installed" ? (p.OldVersion ?? p.Version) : "not installed"}
                  </dd>
                </div>
              ))}
            </dl>
          ))}
      </Card>
    </Section>
  );
}

export function UpdatesTab({ node }: { node: string }) {
  const updates = useAptUpdates(node);
  const me = useSession();
  const reboot = useRebootRequired();
  // How long the containers' section is, is not known before their list is.
  const containers = useCtList(!!me?.features.ctUpdates);
  const containersLoading = !!me?.features.ctUpdates && containers.isPending;
  const navigate = useNavigate();
  const desk = useDesk();
  const block = mutationBlock(me);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [changelog, setChangelog] = useState<AptPackage | undefined>();
  const list = useMemo(
    () => (updates.data ? [...updates.data].sort((a, b) => a.Package.localeCompare(b.Package)) : undefined),
    [updates.data],
  );
  const summary = list ? upgradeSummary(list) : undefined;
  // The upgrade terminal runs over SSH, which reaches only the node PVE_URL points at.
  const local = useLocalNode();
  const isLocal = !local || node === local;
  const canUpgrade = !!me?.features.upgrade && isLocal;

  const refresh = async () => {
    setBusy(true);
    try {
      // runTask follows the UPID and refreshes every ["pve"] query (this list too) when it ends.
      await runTask("Refresh package lists", () => pve.post(pvePath("nodes", node, "apt", "update")));
    } finally {
      setBusy(false);
    }
  };

  const refreshButton = (props: { full?: boolean; size?: "sm" }) => (
    <Button {...props} icon={<RefreshCw size={props.size ? 16 : 17} aria-hidden />} loading={busy} disabled={!!block} onClick={() => void refresh()}>
      Refresh lists
    </Button>
  );
  const upgradeButton = (props: { full?: boolean; size?: "sm" }) =>
    canUpgrade ? (
      <Button
        {...props}
        variant={list && list.length > 0 ? "primary" : "secondary"}
        icon={<SquareTerminal size={props.size ? 16 : 18} aria-hidden />}
        disabled={!!block || !list || list.length === 0}
        onClick={() => setConfirm(true)}
      >
        Upgrade…
      </Button>
    ) : (
      <Button {...props} to={`/console/node${nodeQuery(node, local)}`} icon={<SquareTerminal size={props.size ? 16 : 18} aria-hidden />}>
        Open shell
      </Button>
    );
  const notices = (
    <>
      {isLocal && reboot.data?.required && <RebootBanner status={reboot.data} className="mt-3" />}
      {summary?.kernel && (
        <p className="mt-3 flex gap-2 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
          <span>Includes a new kernel: the node has to reboot after upgrading to run it.</span>
        </p>
      )}
    </>
  );
  const howTo = (
    <p className="mt-3 text-13 leading-snug text-fg-3">
      {block ? <span className="text-warn">{block} </span> : null}
      {canUpgrade ? (
        <>
          Upgrading runs <span className="whitespace-nowrap font-mono text-fg-2">apt-get dist-upgrade</span> in a terminal on the host, where
          you answer its questions.
        </>
      ) : !isLocal && me?.features.upgrade ? (
        <>
          The upgrade terminal works over SSH, which only reaches <span className="font-mono">{local}</span>. On{" "}
          <span className="font-mono">{node}</span>, open the shell, log in and run{" "}
          <span tabIndex={-1} className="select-text whitespace-nowrap font-mono text-fg-2">apt update &amp;&amp; apt dist-upgrade</span>.
        </>
      ) : (
        <>
          Upgrading asks questions, so it is not a button here: open the shell and run{" "}
          <span tabIndex={-1} className="select-text whitespace-nowrap font-mono text-fg-2">apt update &amp;&amp; apt dist-upgrade</span>.
        </>
      )}
    </p>
  );

  const deskUpdates = (
    <Section
      title={
        !list ? (
          "Pending updates"
        ) : list.length === 0 ? (
          "Up to date"
        ) : (
          <span className="num">
            {list.length} {list.length === 1 ? "update" : "updates"} available
          </span>
        )
      }
      action={
        <span className="flex items-center gap-2">
          <Freshness className="text-xs" updatedAt={updates.dataUpdatedAt} stale={updates.isError} />
          {refreshButton({ size: "sm" })}
          {upgradeButton({ size: "sm" })}
        </span>
      }
    >
      {!list && updates.isError ? (
        <ErrorState error={updates.error} onRetry={() => void updates.refetch()} retrying={updates.isFetching} />
      ) : list?.length === 0 ? null : (
        <DataTable
          label="Pending updates"
          rows={list}
          rowKey={(p) => `${p.Package}-${p.Arch ?? ""}`}
          onOpen={setChangelog}
          columns={[
            { key: "name", label: "Package", className: "w-60", sort: (p) => p.Package, render: (p) => <span className="font-mono">{p.Package}</span> },
            { key: "old", label: "Installed", className: "w-44", render: (p) => (p.OldVersion ? <span className="num font-mono" title={p.OldVersion}>{p.OldVersion}</span> : <span className="text-fg-3">-</span>) },
            { key: "new", label: "New", className: "w-44", render: (p) => <span className="num font-mono text-fg" title={p.Version}>{p.Version}</span> },
            { key: "origin", label: "Origin", className: "hidden w-32 @4xl:table-cell", sort: (p) => p.Origin, render: (p) => p.Origin },
            { key: "desc", label: "Description", render: (p) => <span title={p.Title}>{p.Title}</span> },
          ]}
        />
      )}
      {notices}
      {howTo}
    </Section>
  );
  const ctSection = desk ? <CtUpdatesTable node={node} /> : <CtUpdatesSection node={node} />;

  return (
    <>
      {desk ? (
        deskUpdates
      ) : (
        <>
          <Section>
            <Card>
              {!list ? (
                updates.isError ? (
                  <ErrorState error={updates.error} onRetry={() => void updates.refetch()} retrying={updates.isFetching} className="py-4" />
                ) : (
                  <div key="loading" role="status" aria-label="Loading" className="flex items-center gap-3">
                    <Skeleton className="size-11 rounded-control" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-2/5" />
                      <Skeleton className="h-3 w-4/5" />
                    </div>
                  </div>
                )
              ) : (
                <div key="summary" className="flex items-center gap-3">
                  <span
                    className={
                      list.length > 0
                        ? "flex size-11 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent"
                        : "flex size-11 shrink-0 items-center justify-center rounded-control bg-ok-soft text-ok"
                    }
                  >
                    <PackageCheck size={22} aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <div className="text-17 font-semibold leading-snug">
                      {list.length === 0 ? "Up to date" : <><span className="num">{list.length}</span> {list.length === 1 ? "update" : "updates"} available</>}
                    </div>
                  </div>
                </div>
              )}
              {notices}
              {/* One row; they only wrap when large text leaves no room. */}
              <div className="mt-4 flex flex-wrap gap-2.5 [&>*]:w-auto [&>*]:grow">
                {refreshButton({ full: true })}
                {upgradeButton({ full: true })}
              </div>
              {howTo}
            </Card>
          </Section>

          {updates.isPending && (
            <Section title="Pending updates">
              <Card pad="none">
                <SkeletonRows count={4} />
              </Card>
            </Section>
          )}
          {list && list.length > 0 && (
            <Section title="Pending updates" action={<Freshness className="text-xs" updatedAt={updates.dataUpdatedAt} stale={updates.isError} />}>
              <Card pad="none">
                {list.map((p) => (
                  <PackageRow key={`${p.Package}-${p.Arch ?? ""}`} p={p} onOpen={() => setChangelog(p)} />
                ))}
              </Card>
            </Section>
          )}
        </>
      )}
      <After ready={!updates.isPending}>
        <After ready={!containersLoading}>
          <Suspense fallback={<Skeleton className="mb-6 h-40 rounded-card" />}>
            {ctSection}
            {/* In the same boundary: it comes with what stands above it. */}
            <Versions node={node} />
          </Suspense>
        </After>
      </After>

      <Changelog node={node} p={changelog} onClose={() => setChangelog(undefined)} />

      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => {
          armUpgrade();
          void navigate("/console/upgrade");
        }}
        title={`Upgrade ${node}?`}
        subject={node}
        subjectDetail={
          summary ? (
            <>
              <span className="num">{summary.count}</span> {summary.count === 1 ? "package" : "packages"}
            </>
          ) : undefined
        }
        message={
          <>
            {summary?.proxmoxVe ? (
              <span className="mb-2 block text-fg">
                Includes <span className="font-mono">proxmox-ve</span>
                {summary.proxmoxVe.OldVersion ? (
                  <>
                    {" "}
                    <span className="font-mono">
                      {summary.proxmoxVe.OldVersion} → {summary.proxmoxVe.Version}
                    </span>
                  </>
                ) : null}
                .
              </span>
            ) : null}
            {summary?.kernel ? (
              <span className="mb-2 block text-fg">Includes a new kernel: reboot afterwards to run it.</span>
            ) : null}
            {!summary?.proxmoxVe && !summary?.kernel ? (
              <span className="mb-2 block">No new kernel and no new proxmox-ve in this upgrade.</span>
            ) : null}
            <span className="block">
              <span className="font-mono">apt-get dist-upgrade</span> starts in a terminal on the host and asks before it changes
              anything. Keep the screen open until it says it finished: leaving it or losing the connection interrupts the upgrade.
            </span>
          </>
        }
        confirmLabel="Open upgrade terminal"
        tone="default"
        {...(block ? { blocked: block } : {})}
      />
    </>
  );
}
