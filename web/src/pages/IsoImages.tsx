import { Disc3, Download, MoreHorizontal, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { DownloadUrlSheet } from "../components/storage/DownloadUrlSheet.tsx";
import { VolumeSheet, type VolumeMode } from "../components/storage/VolumeSheet.tsx";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useContentOnStorages } from "../lib/download-queries.ts";
import { ISO_PRESETS, downloadTargets, filenameFromUrl } from "../lib/downloads.ts";
import type { IsoPreset } from "../lib/downloads.ts";
import { formatBytes, formatDateTime } from "../lib/format.ts";
import { useDesk } from "../lib/media.ts";
import { mutationBlock, selectedNodeName, useGuests, useNodeName, useSession } from "../lib/queries.ts";
import { deleteBlock, parseVolid, storageReads, toNum, useNodeStorages, volumePathBlock, volumeVmid } from "../lib/storage-queries.ts";
import type { StorageVolume } from "../lib/storage-queries.ts";
import { FastLink } from "../components/ui/FastLink.tsx";
import { After, Button, Card, DataTable, EmptyState, ErrorState, IconButton, ListRow, Page, Section, SkeletonRows, StatusBadge } from "../components/ui/index.ts";

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), ...libraryReads(node, "iso")] : [];
};

type IsoRow = StorageVolume & { storage: string };

function ImagesTable({ rows, onOpen }: { rows: IsoRow[] | undefined; onOpen: (v: IsoRow, mode: VolumeMode) => void }) {
  const me = useSession();
  return (
    <DataTable
      label="ISO images"
      rows={rows}
      rowKey={(v) => `${v.storage}/${v.volid}`}
      onOpen={(v) => onOpen(v, "sheet")}
      onMenu={(v) => onOpen(v, "menu")}
      skeleton={4}
      columns={[
        { key: "name", label: "Name", sort: (v) => parseVolid(v.volid).name, render: (v) => <span title={parseVolid(v.volid).name}>{parseVolid(v.volid).name}</span> },
        { key: "size", label: "Size", className: "w-28", align: "right", sort: (v) => toNum(v.size), render: (v) => formatBytes(toNum(v.size)) },
        { key: "date", label: "Date", className: "w-44", sort: (v) => toNum(v.ctime), render: (v) => <span className="num">{formatDateTime(toNum(v.ctime))}</span> },
        {
          key: "storage",
          label: "Storage",
          className: "w-40",
          sort: (v) => v.storage,
          render: (v) => (
            // Above the row's button.
            <FastLink to={`/storage/${encodeURIComponent(v.storage)}?c=iso`} className="relative z-10 hover:text-fg hover:underline">
              {v.storage}
            </FastLink>
          ),
        },
      ]}
      actions={(v) => {
        const name = parseVolid(v.volid).name;
        const block = mutationBlock(me, volumeVmid(v)) ?? volumePathBlock(v.volid) ?? deleteBlock(v);
        return (
          <>
            <IconButton label={`Delete ${name}`} title={block ?? "Delete"} icon={<Trash2 size={16} aria-hidden />} className="size-8" disabled={!!block} onClick={() => onOpen(v, "delete")} />
            <IconButton label={`More for ${name}`} icon={<MoreHorizontal size={16} aria-hidden />} className="size-8" onClick={() => onOpen(v, "menu")} />
          </>
        );
      }}
    />
  );
}

/** The common images, with whether each is already on a storage. */
function PresetTable({ have, disabled, onDownload }: { have: (p: IsoPreset) => string | undefined; disabled: boolean; onDownload: (p: IsoPreset) => void }) {
  return (
    <DataTable
      label="Common images"
      rows={ISO_PRESETS}
      rowKey={(p) => p.id}
      {...(disabled ? {} : { onOpen: onDownload })}
      columns={[
        { key: "name", label: "Name", className: "w-64", sort: (p) => p.name, render: (p) => p.name },
        { key: "version", label: "Version", className: "w-28", sort: (p) => p.version, render: (p) => <span className="num font-mono">{p.version}</span> },
        { key: "note", label: "What it is", render: (p) => <span title={p.note}>{p.note}</span> },
        {
          key: "state",
          label: "State",
          className: "w-40",
          sort: (p) => have(p) ?? "",
          render: (p) => {
            const on = have(p);
            return on ? <StatusBadge tone="ok" label={`on ${on}`} /> : "–";
          },
        },
      ]}
      actions={(p) => <IconButton label={`Download ${p.name}`} icon={<Download size={16} aria-hidden />} className="size-8" disabled={disabled} onClick={() => onDownload(p)} />}
      actionsClass="w-16"
    />
  );
}

/** Every ISO image on the node's storages, plus "Download from URL" and the common images. */
export default function IsoImages() {
  const node = useNodeName();
  const me = useSession();
  const guests = useGuests().data;
  const storages = useNodeStorages(node);
  const isoStorages = useMemo(() => downloadTargets(storages.data ?? [], "iso").map((s) => s.storage), [storages.data]);
  const lists = useContentOnStorages(node, isoStorages, "iso");
  const [sheet, setSheet] = useState<{ preset?: IsoPreset } | undefined>();
  const [volume, setVolume] = useState<{ storage: string; volid: string; mode: VolumeMode }>();
  const [volumeOpen, setVolumeOpen] = useState(false);
  const block = mutationBlock(me);

  const live: StorageVolume | undefined = useMemo(() => {
    if (!volume) return undefined;
    const i = isoStorages.indexOf(volume.storage);
    return lists[i]?.data?.find((v) => v.volid === volume.volid);
  }, [volume, isoStorages, lists]);

  const count = lists.reduce((n, l) => n + (l.data?.length ?? 0), 0);
  const download = (preset?: IsoPreset) => setSheet(preset ? { preset } : {});
  const openVolume = (storage: string, volid: string, mode: VolumeMode = "sheet") => {
    setVolume({ storage, volid, mode });
    setVolumeOpen(true);
  };
  const desk = useDesk();
  const loading = !storages.data || lists.some((l) => l.isPending);
  const rows = loading ? undefined : lists.flatMap((l, i) => (l.data ?? []).map((v) => ({ ...v, storage: isoStorages[i]! }))).sort((a, b) => a.volid.localeCompare(b.volid, undefined, { numeric: true }));
  const have = (p: IsoPreset) => rows?.find((v) => parseVolid(v.volid).name === filenameFromUrl(p.url))?.storage;

  return (
    <Page
      desk
      back="/storage"
      parent={{ label: "Storage", to: "/storage" }}
      title="ISO images"
      subtitle={storages.data ? <span className="num">{count} on {node}</span> : storages.isError ? undefined : ""}
      actions={
        desk ? (
          <Button size="sm" variant="primary" icon={<Download size={16} aria-hidden />} disabled={!!block || isoStorages.length === 0} title={block} onClick={() => download()}>
            Download from URL
          </Button>
        ) : undefined
      }
    >
      {desk ? (
        <>
          {block && <p className="mb-3 text-13 leading-snug text-fg-2">{block}</p>}
          {!storages.data && storages.isError ? (
            <ErrorState error={storages.error} onRetry={() => void storages.refetch()} retrying={storages.isFetching} />
          ) : storages.data && isoStorages.length === 0 ? (
            <EmptyState icon={<Disc3 size={22} aria-hidden />} title="No ISO storage" description={`No active storage on ${node} holds ISO images.`} />
          ) : (
            <>
              {lists.map((l, i) => !l.data && l.isError && <ErrorState key={isoStorages[i]} error={l.error} onRetry={() => void l.refetch()} retrying={l.isFetching} />)}
              <Section>
                {rows && rows.length === 0 ? (
                  <Card>
                    <p className="text-13 text-fg-2">No ISO images on {node}.</p>
                  </Card>
                ) : (
                  <ImagesTable rows={rows} onOpen={(v, mode) => openVolume(v.storage, v.volid, mode)} />
                )}
              </Section>
              <After ready={!loading}>
                <Section title="Common images">
                  <PresetTable have={have} disabled={!!block || isoStorages.length === 0} onDownload={download} />
                  <p className="mt-2 px-1 text-xs leading-snug text-fg-3">
                    Official download links. Checksums are not built in: the form links to each publisher's list so you can paste one.
                  </p>
                </Section>
              </After>
            </>
          )}
        </>
      ) : (
        <>
      <Section>
        <Button full className="desk:w-auto desk:px-6" variant="primary" icon={<Download size={18} aria-hidden />} disabled={!!block || isoStorages.length === 0} onClick={() => download()}>
          Download from URL
        </Button>
        {block && <p className="mt-2 text-13 leading-snug text-fg-2">{block}</p>}
      </Section>

      {!storages.data ? (
        storages.isError ? (
          <ErrorState error={storages.error} onRetry={() => void storages.refetch()} retrying={storages.isFetching} />
        ) : (
          <Card pad="none">
            <SkeletonRows count={3} />
          </Card>
        )
      ) : isoStorages.length === 0 ? (
        <EmptyState icon={<Disc3 size={22} aria-hidden />} title="No ISO storage" description={`No active storage on ${node} holds ISO images.`} />
      ) : (
        isoStorages.map((st, i) => {
          const l = lists[i];
          const items = [...(l?.data ?? [])].sort((a, b) => a.volid.localeCompare(b.volid, undefined, { numeric: true }));
          return (
            <Section key={st} title={st} to={`/storage/${encodeURIComponent(st)}?c=iso`} toLabel="Open storage">
              {!l?.data ? (
                l?.isError ? (
                  <ErrorState error={l.error} onRetry={() => void l.refetch()} retrying={l.isFetching} />
                ) : (
                  <Card pad="none">
                    <SkeletonRows count={2} />
                  </Card>
                )
              ) : items.length === 0 ? (
                <Card>
                  <p className="text-13 text-fg-2">No ISO images on {st}.</p>
                </Card>
              ) : (
                <Card pad="none">
                  {items.map((v) => (
                    <ListRow
                      key={v.volid}
                      title={<span className="[overflow-wrap:anywhere]">{parseVolid(v.volid).name}</span>}
                      subtitle={formatDateTime(toNum(v.ctime))}
                      trailing={<span className="num">{formatBytes(toNum(v.size))}</span>}
                      onClick={() => openVolume(st, v.volid)}
                    />
                  ))}
                </Card>
              )}
            </Section>
          );
        })
      )}

      <After ready={storages.isError || (!!storages.data && !lists.some((l) => l.isPending))}>
        <Section title="Common images">
          <Card pad="none">
            {ISO_PRESETS.map((p) => (
              <ListRow
                key={p.id}
                title={p.name}
                subtitle={
                  <>
                    <span className="num font-mono">{p.version}</span> · {p.note}
                  </>
                }
                trailing={<Download size={18} className="text-accent" aria-hidden />}
                disabled={!!block || isoStorages.length === 0}
                onClick={() => download(p)}
              />
            ))}
          </Card>
          <p className="mt-2 px-1 text-xs leading-snug text-fg-3">
            Official download links. Checksums are not built in: the form links to each publisher's list so you can paste one.
          </p>
        </Section>
      </After>
        </>
      )}

      {node && (
        <DownloadUrlSheet open={!!sheet} onClose={() => setSheet(undefined)} node={node} content="iso" preset={sheet?.preset} />
      )}
      {node && volume && (
        <VolumeSheet
          volume={volumeOpen ? live : undefined}
          mode={volume.mode}
          node={node}
          storage={volume.storage}
          guests={guests}
          onClose={() => setVolumeOpen(false)}
        />
      )}
      <DockSpacer />
    </Page>
  );
}
