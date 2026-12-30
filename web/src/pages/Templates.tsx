import { Box, Download, ExternalLink, PackageOpen, SearchX, SquareTerminal, Trash2 } from "lucide-react";
import { useNavigate } from "react-router";
import { useDeferredValue, useMemo, useState } from "react";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { useDebouncedUrlParam, useUrlParam } from "../components/node/url.ts";
import { Notice } from "../components/guest/shared.tsx";
import { OciImagePanel } from "../components/storage/OciImagePanel.tsx";
import { VolumeSheet } from "../components/storage/VolumeSheet.tsx";
import { pve, pvePath } from "../lib/api.ts";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useAplinfo, useDownloadAccess, useStorageContentOf } from "../lib/download-queries.ts";
import { applianceTitle, downloadTargets, groupAppliances, safeInfoPage, sectionLabel, storageOptions, templatesOnStorage } from "../lib/downloads.ts";
import type { Appliance } from "../lib/downloads.ts";
import type { StorageVolume } from "../lib/storage-queries.ts";
import { useDesk } from "../lib/media.ts";
import { formatBytes, formatDateTime } from "../lib/format.ts";
import { mutationBlock, selectedNodeName, useGuests, useNodeName, useSession } from "../lib/queries.ts";
import { deleteBlock, parseVolid, storageReads, toNum, useNodeStorages, volumePathBlock, volumeVmid } from "../lib/storage-queries.ts";
import { runTask } from "../lib/tasks.ts";
import {
  BottomSheet,
  Button,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  IconButton,
  KeyValue,
  ListRow,
  Meta,
  Page,
  SearchInput,
  Section,
  Select,
  SkeletonRows,
  StatusBadge,
  Tabs,
} from "../components/ui/index.ts";

const TABS = [
  { value: "catalogue", label: "Catalogue" },
  { value: "oci", label: "OCI image" },
] as const;
type Tab = (typeof TABS)[number]["value"];

/** Rows shown per section before "Show all". */
const SECTION_PREVIEW = 30;

const download = (node: string, storage: string, template: string) =>
  void runTask(`Download ${template}`, () => pve.post(pvePath("nodes", node, "aplinfo"), { storage, template }));

const containerFrom = (storage: string, template: string) => `/guests/new/ct?template=${encodeURIComponent(`${storage}:vztmpl/${template}`)}`;

/** The catalogue as one table, grouped by section until a heading sorts it. */
function CatalogueTable({ groups, node, storage, volumes, block, onOpen, onDelete }: {
  groups: { section: string; items: Appliance[] }[] | undefined;
  node: string;
  storage: string;
  /** The templates on the chosen storage, by file name. */
  volumes: ReadonlyMap<string, StorageVolume>;
  block: string | undefined;
  onOpen: (a: Appliance) => void;
  onDelete: (volid: string) => void;
}) {
  const me = useSession();
  const navigate = useNavigate();
  const rows = useMemo(() => groups?.flatMap((g) => g.items), [groups]);
  const vol = (a: Appliance) => volumes.get(a.template);
  const archOf = (a: Appliance) => (a.architecture && a.architecture !== "amd64" ? a.architecture : undefined);
  return (
    <DataTable
      label="Container templates"
      rows={rows}
      rowKey={(a) => a.template}
      onOpen={onOpen}
      group={(a) => sectionLabel(a.section ?? "")}
      skeleton={10}
      columns={[
        {
          key: "name",
          label: "Name",
          sort: applianceTitle,
          render: (a) => (
            <span title={a.description}>
              {applianceTitle(a)}
              {archOf(a) && <span className="font-normal text-fg-2"> ({archOf(a)})</span>}
            </span>
          ),
        },
        { key: "version", label: "Version", className: "w-32", sort: (a) => a.version, render: (a) => <span className="num font-mono">{a.version ?? "–"}</span> },
        { key: "size", label: "Size", className: "w-28", align: "right", sort: (a) => toNum(vol(a)?.size), render: (a) => formatBytes(toNum(vol(a)?.size)) },
        { key: "date", label: "Downloaded", className: "w-40", sort: (a) => toNum(vol(a)?.ctime), render: (a) => <span className="num">{formatDateTime(toNum(vol(a)?.ctime))}</span> },
        {
          key: "state",
          label: "State",
          className: "w-36",
          sort: (a) => (vol(a) ? "a" : "b"),
          render: (a) => (vol(a) ? <StatusBadge tone="ok" label={`on ${storage}`} /> : "–"),
        },
      ]}
      actions={(a) => {
        const v = vol(a);
        const title = applianceTitle(a);
        if (!v) {
          return <IconButton label={`Download ${title} to ${storage || "a storage"}`} title={block ?? `Download to ${storage}`} icon={<Download size={16} aria-hidden />} className="size-8" disabled={!!block || !storage} onClick={() => download(node, storage, a.template)} />;
        }
        const del = mutationBlock(me, volumeVmid(v)) ?? volumePathBlock(v.volid) ?? deleteBlock(v);
        const create = mutationBlock(me);
        return (
          <>
            <IconButton label={`New container from ${title}`} title={create ?? "New container from it"} icon={<Box size={16} aria-hidden />} className="size-8" disabled={!!create} onClick={() => void navigate(containerFrom(storage, a.template))} />
            <IconButton label={`Delete ${title} from ${storage}`} title={del ?? "Delete"} icon={<Trash2 size={16} aria-hidden />} className="size-8" disabled={!!del} onClick={() => onDelete(v.volid)} />
          </>
        );
      }}
    />
  );
}

function TemplateSheet({
  a,
  open,
  onClose,
  node,
  storage,
  present,
  block,
}: {
  a: Appliance | undefined;
  open: boolean;
  onClose: () => void;
  node: string;
  storage: string;
  present: boolean;
  block: string | undefined;
}) {
  if (!a) return null;
  const start = () => {
    onClose();
    download(node, storage, a.template);
  };
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      pad="none"
      desktopMode="drawer"
      title={applianceTitle(a)}
      subtitle={<span className="font-mono">{a.template}</span>}
      footer={
        present ? (
          <Button variant="primary" full icon={<Box size={18} aria-hidden />} disabled={!!block} to={containerFrom(storage, a.template)}>
            New container from it
          </Button>
        ) : (
          <Button variant="primary" full icon={<Download size={18} aria-hidden />} disabled={!!block || !storage} onClick={start}>
            Download to {storage || "…"}
          </Button>
        )
      }
    >
      <div className="space-y-3 px-gutter pb-3">
        {a.description && <p className="text-15 leading-snug">{a.description}</p>}
        {block && <Notice tone="blocked">{block}</Notice>}
        {present && <Notice>This template is already on {storage}.</Notice>}
      </div>
      <KeyValue
        className="border-y border-line"
        items={[
          { label: "File", value: a.template, mono: true, wrap: true },
          { label: "OS", value: a.os, mono: true },
          { label: "Version", value: a.version, mono: true },
          { label: "Section", value: a.section ? sectionLabel(a.section) : undefined },
          { label: "Type", value: a.type },
          !!a.architecture && { label: "Architecture", value: a.architecture, mono: true },
          !!a.maintainer && { label: "Maintainer", value: a.maintainer, wrap: true },
          !!a.source && { label: "Source", value: a.source, mono: true, wrap: true },
        ]}
      />
      {safeInfoPage(a.infopage) && (
        <div className="px-gutter pt-3 pb-2">
          <a
            href={safeInfoPage(a.infopage)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-touch items-center gap-1.5 text-15 font-medium text-accent"
          >
            Project page <ExternalLink size={15} aria-hidden />
          </a>
        </div>
      )}
    </BottomSheet>
  );
}

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), ...libraryReads(node, "vztmpl")] : [];
};

export default function Templates() {
  const node = useNodeName();
  const me = useSession();
  const apl = useAplinfo(node);
  const storages = useNodeStorages(node);
  const targets = useMemo(() => downloadTargets(storages.data ?? [], "vztmpl"), [storages.data]);
  const [storageParam, setStorageParam] = useUrlParam<string>("storage", "");
  const storage = targets.some((s) => s.storage === storageParam) ? storageParam : (targets[0]?.storage ?? "");
  const [tab, setTab] = useUrlParam<Tab>("tab", "catalogue", ["catalogue", "oci"]);
  const [q, setQ, flushQ] = useDebouncedUrlParam("q");
  const dq = useDeferredValue(q);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [sheet, setSheet] = useState<Appliance>();
  const [open, setOpen] = useState(false);

  const onStorage = useStorageContentOf(node, storage || undefined, "vztmpl");
  const present = useMemo(() => templatesOnStorage(onStorage.data ?? []), [onStorage.data]);
  const groups = useMemo(() => groupAppliances(apl.data ?? [], dq), [apl.data, dq]);
  const access = useDownloadAccess("template", node, storage || undefined);
  const block = mutationBlock(me) ?? access;
  const total = apl.data?.length ?? 0;
  const desk = useDesk();
  const guests = useGuests().data;
  const volumes = useMemo(() => new Map((onStorage.data ?? []).map((v) => [parseVolid(v.volid).name, v])), [onStorage.data]);
  const [deleting, setDeleting] = useState<string>();
  const count = storage ? `${present.size} ${present.size === 1 ? "template" : "templates"} on ${storage}` : undefined;

  return (
    <Page
      desk
      back="/storage"
      parent={{ label: "Storage", to: "/storage" }}
      title="CT templates"
      subtitle={
        tab === "oci" ? (
          `Docker/OCI images on ${node}`
        ) : apl.data ? (
          <span className="num">
            <Meta items={[`${total} available on ${node}`, desk && count]} />
          </span>
        ) : apl.isError ? undefined : (
          ""
        )
      }
      toolbar={
        <>
          <Tabs label="Template sources" items={[...TABS]} value={tab} onChange={setTab} />
          {tab === "catalogue" && (total > 0 || apl.isPending) && (
            <div className="px-gutter py-2 desk:flex desk:items-center desk:gap-3 desk:px-4">
              <SearchInput value={q} onChange={setQ} onBlur={flushQ} placeholder="Name, OS, description" label="Search templates" className="desk:max-w-xl desk:flex-1" />
              {desk && (
                <span className="flex shrink-0 items-center gap-2 text-13 text-fg-2">
                  <span aria-hidden>Download to</span>
                  <Select compact label="Download to" value={storage} onChange={(v) => setStorageParam(v)} options={storageOptions(targets)} disabled={targets.length === 0} />
                </span>
              )}
            </div>
          )}
        </>
      }
    >
      {tab === "oci" ? (
        <OciImagePanel node={node ?? ""} storage={storage} onStorage={(v) => setStorageParam(v)} targets={targets} storagesLoaded={!!storages.data} />
      ) : (
      <>
      {desk ? (
        <>
          {block && <Notice tone="blocked" className="mb-3">{block}</Notice>}
          {storages.data && targets.length === 0 && <Notice className="mb-3">No active storage on {node} holds container templates.</Notice>}
        </>
      ) : (
      <Section>
        <Select
          label="Download to"
          value={storage}
          onChange={(v) => setStorageParam(v)}
          options={storageOptions(targets)}
          disabled={targets.length === 0}
          hint={
            // A blank line while the storages load: the hint would push the list down.
            !storages.data && !storages.isError
              ? "\u00a0"
              : storages.data && targets.length === 0
              ? `No active storage on ${node} holds container templates.`
              : storage
                ? `${present.size} ${present.size === 1 ? "template" : "templates"} on ${storage}`
                : undefined
          }
        />
        {block && <Notice tone="blocked" className="mt-3">{block}</Notice>}
      </Section>
      )}

      {!apl.data ? (
        apl.isError ? (
          <ErrorState error={apl.error} onRetry={() => void apl.refetch()} retrying={apl.isFetching} />
        ) : desk ? (
          <CatalogueTable groups={undefined} node={node ?? ""} storage={storage} volumes={volumes} block={block} onOpen={setSheet} onDelete={setDeleting} />
        ) : (
          <Card pad="none">
            <SkeletonRows count={6} />
          </Card>
        )
      ) : total === 0 ? (
        <EmptyState
          icon={<PackageOpen size={22} aria-hidden />}
          title="The template list is empty"
          description={<>{node} has not downloaded the appliance index yet. Proxmox refreshes it once a day (pve-daily-update), or right away with <span tabIndex={-1} className="select-text font-mono">pveam update</span> in the node shell; the API has no way to start it.</>}
          action={
            me?.features.nodeShell ? (
              <Button to="/console/node" icon={<SquareTerminal size={18} aria-hidden />}>
                Open node shell
              </Button>
            ) : undefined
          }
        />
      ) : groups.length === 0 ? (
        <EmptyState
          icon={<SearchX size={22} aria-hidden />}
          title="No template matches"
          action={<Button onClick={() => setQ("")}>Clear search</Button>}
        />
      ) : desk ? (
        <CatalogueTable
          groups={groups}
          node={node ?? ""}
          storage={storage}
          volumes={volumes}
          block={block}
          onOpen={(a) => {
            setSheet(a);
            setOpen(true);
          }}
          onDelete={setDeleting}
        />
      ) : (
        groups.map((g) => {
          const all = expanded.has(g.section) || dq.trim() !== "";
          const shown = all ? g.items : g.items.slice(0, SECTION_PREVIEW);
          return (
            <Section key={g.section} title={<span className="num">{sectionLabel(g.section)}</span>}>
              <Card pad="none">
                {shown.map((a) => {
                  const here = present.has(a.template);
                  return (
                    <ListRow
                      key={a.template}
                      align="start"
                      title={applianceTitle(a)}
                      subtitle={
                        <>
                          <span className="num font-mono">
                            <Meta items={[a.os, a.version, a.architecture !== "amd64" && a.architecture]} />
                          </span>
                          {a.description && a.description !== a.headline && <span className="block truncate">{a.description}</span>}
                        </>
                      }
                      trailing={here ? <StatusBadge tone="ok" label={`on ${storage}`} /> : <Download size={18} className="text-fg-3" aria-label="Not downloaded" />}
                      onClick={() => {
                        setSheet(a);
                        setOpen(true);
                      }}
                    />
                  );
                })}
                {shown.length < g.items.length && (
                  <button
                    type="button"
                    className="pressable min-h-touch w-full px-gutter text-center text-13 font-medium text-accent"
                    onClick={() => setExpanded((prev) => new Set(prev).add(g.section))}
                  >
                    Show all {g.items.length}
                  </button>
                )}
              </Card>
            </Section>
          );
        })
      )}
      </>
      )}
      <TemplateSheet
        a={sheet}
        open={open}
        onClose={() => setOpen(false)}
        node={node ?? ""}
        storage={storage}
        present={!!sheet && present.has(sheet.template)}
        // A template already there needs no download, so no download privilege.
        block={sheet && present.has(sheet.template) ? mutationBlock(me) : block}
      />
      {node && (
        <VolumeSheet volume={onStorage.data?.find((v) => v.volid === deleting)} mode="delete" node={node} storage={storage} guests={guests} onClose={() => setDeleting(undefined)} />
      )}
      <DockSpacer />
    </Page>
  );
}
