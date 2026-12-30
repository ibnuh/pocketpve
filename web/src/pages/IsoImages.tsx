import { Disc3, Download } from "lucide-react";
import { useMemo, useState } from "react";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { DownloadUrlSheet } from "../components/storage/DownloadUrlSheet.tsx";
import { VolumeSheet } from "../components/storage/VolumeSheet.tsx";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useContentOnStorages } from "../lib/download-queries.ts";
import { ISO_PRESETS, downloadTargets } from "../lib/downloads.ts";
import type { IsoPreset } from "../lib/downloads.ts";
import { formatBytes, formatDateTime } from "../lib/format.ts";
import { mutationBlock, selectedNodeName, useGuests, useNodeName, useSession } from "../lib/queries.ts";
import { parseVolid, storageReads, toNum, useNodeStorages } from "../lib/storage-queries.ts";
import type { StorageVolume } from "../lib/storage-queries.ts";
import { After, Button, Card, EmptyState, ErrorState, ListRow, Page, Section, SkeletonRows } from "../components/ui/index.ts";

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), ...libraryReads(node, "iso")] : [];
};

/** Every ISO image on the node's storages, plus "Download from URL" and the common images. */
export default function IsoImages() {
  const node = useNodeName();
  const me = useSession();
  const guests = useGuests().data;
  const storages = useNodeStorages(node);
  const isoStorages = useMemo(() => downloadTargets(storages.data ?? [], "iso").map((s) => s.storage), [storages.data]);
  const lists = useContentOnStorages(node, isoStorages, "iso");
  const [sheet, setSheet] = useState<{ preset?: IsoPreset } | undefined>();
  const [volume, setVolume] = useState<{ storage: string; volid: string }>();
  const [volumeOpen, setVolumeOpen] = useState(false);
  const block = mutationBlock(me);

  const live: StorageVolume | undefined = useMemo(() => {
    if (!volume) return undefined;
    const i = isoStorages.indexOf(volume.storage);
    return lists[i]?.data?.find((v) => v.volid === volume.volid);
  }, [volume, isoStorages, lists]);

  const count = lists.reduce((n, l) => n + (l.data?.length ?? 0), 0);
  const download = (preset?: IsoPreset) => setSheet(preset ? { preset } : {});

  return (
    <Page
      desk
      back="/storage"
      parent={{ label: "Storage", to: "/storage" }}
      title="ISO images"
      subtitle={storages.data ? <span className="num">{count} on {node}</span> : storages.isError ? undefined : ""}
    >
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
                      onClick={() => {
                        setVolume({ storage: st, volid: v.volid });
                        setVolumeOpen(true);
                      }}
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

      {node && (
        <DownloadUrlSheet open={!!sheet} onClose={() => setSheet(undefined)} node={node} content="iso" preset={sheet?.preset} />
      )}
      {node && volume && (
        <VolumeSheet
          volume={volumeOpen ? live : undefined}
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
