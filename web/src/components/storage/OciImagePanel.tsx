import { Boxes, CloudDownload, FlaskConical, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { ApiError, errorMessage, pve, pvePath } from "../../lib/api.ts";
import { useDownloadAccess, useStorageContentOf } from "../../lib/download-queries.ts";
import { storageOptions } from "../../lib/downloads.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { OCI_PRESETS, defaultOciName, isOciTemplate, ociTemplateName, parseOciReference, validateOciFilename } from "../../lib/oci.ts";
import type { OciPreset } from "../../lib/oci.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { deleteBlock, parseVolid, toNum, volumePathBlock, volumeVmid } from "../../lib/storage-queries.ts";
import { useDesk } from "../../lib/media.ts";
import type { NodeStorage, StorageVolume } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { Notice } from "../guest/shared.tsx";
import { Button, Card, Chip, DataTable, EmptyState, ErrorState, Gap, IconButton, ListRow, Meta, Section, Select, SkeletonRows, StatusBadge, TextField } from "../ui/index.ts";
import { VolumeSheet, type VolumeMode } from "./VolumeSheet.tsx";

/** What PVE does with a pulled image when a container is created from it (pve-container 6,
 *  LXC/Create.pm restore_oci_archive). */
function OciExplainer() {
  return (
    <Card className="space-y-2.5 text-13 leading-snug text-fg-2">
      <p className="flex items-center gap-2 text-15 font-semibold text-fg">
        <FlaskConical size={16} className="shrink-0 text-warn" aria-hidden />
        OCI app containers <StatusBadge tone="warn" label="tech preview" />
      </p>
      <p>
        Proxmox VE 9 can pull an image from a Docker/OCI registry onto a template storage and create a container from it, like from a CT
        template. Proxmox marks this as a technology preview: behaviour may still change.
      </p>
      <details className="group">
        <summary className="pressable inline-flex min-h-touch cursor-pointer items-center font-medium text-accent">How these containers differ</summary>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            <b className="font-medium text-fg">Entrypoint.</b> The image's Entrypoint and Cmd become the container's <span className="font-mono">entrypoint</span>{" "}
            and run as its first process instead of a full init system. Proxmox then switches the console mode to{" "}
            <span className="font-mono">console</span> and lets the host manage the network (address from the CT's network settings).
          </li>
          <li>
            <b className="font-medium text-fg">Environment.</b> The image's Env variables are stored in the container's <span className="font-mono">env</span>{" "}
            option, where you can change them. User, working directory and stop signal are carried over too.
          </li>
          <li>
            <b className="font-medium text-fg">Base images.</b> Alpine, Debian or Ubuntu images only start a shell: use them through the console, or as a base
            for your own setup. App images (nginx, …) start their service.
          </li>
          <li>
            <b className="font-medium text-fg">Volumes.</b> Paths the image declares as volumes only get empty directories. Add a mount point there to keep
            data apart from the root disk.
          </li>
          <li>
            <b className="font-medium text-fg">Updates.</b> The template is a copy of the tag at pull time, for the host's architecture. To update, pull
            again under a new name and recreate the container. The API takes no registry login: public images only.
          </li>
        </ul>
      </details>
    </Card>
  );
}

function OciRow({ v, onOpen }: { v: StorageVolume; onOpen: (volid: string) => void }) {
  const created = toNum(v.ctime);
  return (
    <ListRow
      leading={<Boxes size={20} className="text-accent" aria-hidden />}
      title={<span className="font-mono">{ociTemplateName(v.volid)}</span>}
      subtitle={<span className="num"><Meta items={[formatBytes(toNum(v.size)), created ? formatDateTime(created) : undefined]} /></span>}
      chevron
      onClick={() => onOpen(v.volid)}
    />
  );
}

/** The pulled images as a table, for `desk:` screens. */
function OciTable({ rows, onOpen }: { rows: StorageVolume[] | undefined; onOpen: (volid: string, mode: VolumeMode) => void }) {
  const me = useSession();
  return (
    <DataTable
      label="OCI images"
      rows={rows}
      rowKey={(v) => v.volid}
      onOpen={(v) => onOpen(v.volid, "sheet")}
      onMenu={(v) => onOpen(v.volid, "menu")}
      skeleton={2}
      columns={[
        { key: "name", label: "Image", sort: (v) => ociTemplateName(v.volid), render: (v) => <span className="font-mono" title={ociTemplateName(v.volid)}>{ociTemplateName(v.volid)}</span> },
        { key: "size", label: "Size", className: "w-28", align: "right", sort: (v) => toNum(v.size), render: (v) => formatBytes(toNum(v.size)) },
        { key: "date", label: "Pulled", className: "w-44", sort: (v) => toNum(v.ctime), render: (v) => <span className="num">{formatDateTime(toNum(v.ctime))}</span> },
      ]}
      actionsClass="w-16"
      actions={(v) => {
        const name = ociTemplateName(v.volid);
        const block = mutationBlock(me, volumeVmid(v)) ?? volumePathBlock(v.volid) ?? deleteBlock(v);
        return <IconButton label={`Delete ${name}`} title={block ?? "Delete"} icon={<Trash2 size={16} aria-hidden />} className="size-8" disabled={!!block} onClick={() => onOpen(v.volid, "delete")} />;
      }}
    />
  );
}

export interface OciImagePanelProps {
  node: string;
  storage: string;
  onStorage: (storage: string) => void;
  /** Storages of the node that hold container templates (downloadTargets(…, "vztmpl")). */
  targets: readonly NodeStorage[];
  storagesLoaded: boolean;
}

/** The "OCI image" tab of the templates screen: pull an image with
 *  `POST nodes/{node}/storage/{storage}/oci-registry-pull`, and list the pulled ones. */
export function OciImagePanel({ node, storage, onStorage, targets, storagesLoaded }: OciImagePanelProps) {
  const me = useSession();
  const guests = useGuests();
  const [reference, setReference] = useState("");
  const [preset, setPreset] = useState<OciPreset>();
  const [filename, setFilename] = useState("");
  const [filenameTouched, setFilenameTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sheet, setSheet] = useState<{ volid: string; mode: VolumeMode }>();
  const openSheet = (volid: string, mode: VolumeMode = "sheet") => setSheet({ volid, mode });
  const desk = useDesk();

  const parsed = parseOciReference(reference);
  const ref = parsed.ok ? parsed.ref : undefined;
  const suggested = ref ? defaultOciName(ref) : "";
  const name = filenameTouched ? filename : suggested;
  const check = validateOciFilename(name);

  const content = useStorageContentOf(node || undefined, storage || undefined, "vztmpl");
  const all = content.data;
  const oci = useMemo(() => (all ?? []).filter(isOciTemplate).sort((a, b) => a.volid.localeCompare(b.volid)), [all]);
  const exists = !check.error && !!all?.some((v) => parseVolid(v.volid).name === check.file);
  const target = targets.find((s) => s.storage === storage);

  const access = useDownloadAccess("oci", node || undefined, storage || undefined);
  const block = mutationBlock(me) ?? access;
  const formBlock = block ?? (ref ? undefined : "reference") ?? check.error ?? (storage ? undefined : "storage") ?? (exists ? "exists" : undefined);

  const pick = (p: OciPreset) => {
    setPreset(p);
    setReference(p.reference);
    setFilenameTouched(false);
    setError(undefined);
  };

  const pull = async () => {
    if (formBlock || !ref) return;
    setBusy(true);
    setError(undefined);
    try {
      await runTask(
        `Pull ${ref.repository}:${ref.tag}`,
        () => pve.post(pvePath("nodes", node, "storage", storage, "oci-registry-pull"), { reference: ref.full, filename: check.base }),
        { rethrow: true },
      );
      // Started: clear the form so it does not report the new file as a clash.
      setReference("");
      setPreset(undefined);
      setFilename("");
      setFilenameTouched(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 403 && !/read-only/i.test(e.message))
        setError(
          `Proxmox refused: ${errorMessage(e)}. The API token needs Datastore.AllocateTemplate on /storage/${storage} and Sys.AccessNetwork on /nodes/${node}.`,
        );
      else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sheetVolume = sheet ? all?.find((v) => v.volid === sheet.volid) : undefined;

  return (
    // At `desk:` the form on the left, what has been pulled on the right.
    <div className="desk:grid desk:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] desk:items-start desk:gap-x-6">
      <div className="min-w-0">
      <Section>
        <OciExplainer />
      </Section>

      <Section title="Pull an image">
        <Card className="space-y-4">
          {block && <Notice tone="blocked">{block}</Notice>}
          {error && <Notice tone="warn" copyable>{error}</Notice>}
          <div>
            <div className="mb-1.5 text-13 font-medium text-fg-2">Popular images</div>
            <div className="no-scrollbar -mx-4 -my-0.5 flex gap-2 overflow-x-auto px-4 py-1">
              {OCI_PRESETS.map((p) => (
                <Chip key={p.id} selected={preset?.id === p.id && reference === p.reference} onClick={() => pick(p)}>
                  {p.name}
                </Chip>
              ))}
            </div>
          </div>
          <TextField
            label="Image reference"
            value={reference}
            onChange={(v) => {
              setReference(v);
              setError(undefined);
            }}
            placeholder="docker.io/library/alpine:latest"
            error={reference.trim() && !parsed.ok ? parsed.error : undefined}
            hint={
              ref ? (
                <span className="[overflow-wrap:anywhere]">
                  Pulls <span className="font-mono">{ref.full}</span>
                  {preset && reference === preset.reference ? `. ${preset.note}` : ""}
                </span>
              ) : (
                "registry/name:tag, e.g. ghcr.io/owner/image:1.0. Docker Hub names can be short (nginx:alpine)."
              )
            }
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            mono
          />
          <Select
            label="Storage"
            value={storage}
            onChange={onStorage}
            options={storageOptions(targets)}
            disabled={targets.length === 0}
            hint={storagesLoaded && targets.length === 0 ? `No active file storage on ${node} holds container templates.` : undefined}
          />
          <TextField
            label="File name"
            value={name}
            onChange={(v) => {
              setFilename(v);
              setFilenameTouched(true);
            }}
            placeholder={suggested || "name"}
            error={
              name || filenameTouched
                ? (check.error ??
                  (exists ? `${check.file} is already on ${storage}. Proxmox does not overwrite it: pick another name or delete it first.` : undefined))
                : undefined
            }
            hint={check.error || !name ? "Proxmox adds .tar" : `Saved as ${check.file}`}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            mono
          />
          <Button
            variant="primary"
            full
            loading={busy}
            disabled={!!formBlock}
            icon={<CloudDownload size={18} aria-hidden />}
            onClick={() => void pull()}
          >
            {target ? `Pull to ${storage}` : "Pull image"}
          </Button>
        </Card>
      </Section>
      </div>

      <div className="min-w-0">
      <Section title={<span className="num">OCI images on {storage || "…"}{all ? <><Gap />{oci.length}</> : null}</span>}>
        {!all ? (
          content.isError ? (
            <ErrorState error={content.error} onRetry={() => void content.refetch()} retrying={content.isFetching} />
          ) : storage ? (
            desk ? (
              <OciTable rows={undefined} onOpen={openSheet} />
            ) : (
              <Card pad="none">
                <SkeletonRows count={2} />
              </Card>
            )
          ) : null
        ) : oci.length === 0 ? (
          <EmptyState icon={<Boxes size={22} aria-hidden />} title="No OCI images yet" description={`Images you pull to ${storage} show up here.`} />
        ) : desk ? (
          <OciTable rows={oci} onOpen={openSheet} />
        ) : (
          <Card pad="none">
            {oci.map((v) => (
              <OciRow key={v.volid} v={v} onOpen={openSheet} />
            ))}
          </Card>
        )}
      </Section>
      </div>
      <VolumeSheet volume={sheetVolume} mode={sheet?.mode} node={node} storage={storage} guests={guests.data} onClose={() => setSheet(undefined)} />
    </div>
  );
}
