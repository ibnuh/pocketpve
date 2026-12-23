import { Download, ExternalLink, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, errorMessage, pve, pvePath } from "../../lib/api.ts";
import type { Params } from "../../lib/api.ts";
import { useDownloadAccess, useStorageContentOf, useUrlMetadata } from "../../lib/download-queries.ts";
import {
  CHECKSUM_ALGORITHMS,
  COMPRESSIONS,
  CONTENT_EXTENSIONS,
  ISO_PRESETS,
  algorithmForChecksum,
  cleanChecksum,
  contentForFilename,
  downloadTargets,
  filenameFromUrl,
  splitCompression,
  validateChecksum,
  validateFilename,
  validateUrl,
} from "../../lib/downloads.ts";
import type { ChecksumAlgorithm, Compression, DownloadContent, IsoPreset } from "../../lib/downloads.ts";
import { formatBytes } from "../../lib/format.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { contentLabel, parseVolid, toNum, useNodeStorages } from "../../lib/storage-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { Notice } from "../guest/shared.tsx";
import { BottomSheet, Button, Chip, Segmented, Select, Switch, TextField } from "../ui/index.ts";

const CONTENT_ITEMS: { value: DownloadContent; label: string }[] = [
  { value: "iso", label: "ISO image" },
  { value: "vztmpl", label: "CT template" },
  { value: "import", label: "Import" },
];

export interface DownloadUrlSheetProps {
  open: boolean;
  onClose: () => void;
  node: string;
  /** Preselected storage (the storage screen). */
  storage?: string;
  /** Preselected content type. */
  content?: DownloadContent;
  /** Prefill from one of the common images. */
  preset?: IsoPreset;
}

/** Waits until typing pauses before the URL is looked up. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const ExtLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline">
    {children}
    <ExternalLink size={12} aria-hidden />
  </a>
);

/** "Download from URL": PVE fetches the file itself (`download-url`), so nothing passes
 *  through the phone. The form checks the URL with `query-url-metadata` first. */
export function DownloadUrlSheet(props: DownloadUrlSheetProps) {
  // A fresh form every time it opens.
  const [generation, setGeneration] = useState(0);
  const [wasOpen, setWasOpen] = useState(props.open);
  if (props.open !== wasOpen) {
    setWasOpen(props.open);
    if (props.open) setGeneration((g) => g + 1);
  }
  return <DownloadForm key={generation} {...props} />;
}

function DownloadForm({ open, onClose, node, storage: initialStorage, content: initialContent, preset: initialPreset }: DownloadUrlSheetProps) {
  const me = useSession();
  const storages = useNodeStorages(node);
  const [url, setUrl] = useState(initialPreset?.url ?? "");
  const [content, setContent] = useState<DownloadContent>(initialPreset ? "iso" : (initialContent ?? "iso"));
  const [contentTouched, setContentTouched] = useState(!!initialPreset);
  const [storage, setStorage] = useState(initialStorage ?? "");
  const [filename, setFilename] = useState("");
  const [filenameTouched, setFilenameTouched] = useState(false);
  const [compression, setCompression] = useState<Compression | "">("");
  const [checksumText, setChecksumText] = useState("");
  const [algorithm, setAlgorithm] = useState<ChecksumAlgorithm>(initialPreset?.algorithm ?? "sha256");
  const [verify, setVerify] = useState(true);
  const [preset, setPreset] = useState<IsoPreset | undefined>(initialPreset);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const urlError = validateUrl(url);
  const lookupUrl = useDebounced(urlError ? "" : url.trim(), 500);
  const meta = useUrlMetadata(node, lookupUrl, verify);

  // Content types this node can take at all, and the storages for the chosen one.
  const all = useMemo(() => storages.data ?? [], [storages.data]);
  const contentItems = CONTENT_ITEMS.filter((c) => downloadTargets(all, c.value).length > 0);
  const targets = useMemo(() => downloadTargets(all, content), [all, content]);
  const target = targets.find((s) => s.storage === storage);

  // Keep the storage valid for the content type.
  useEffect(() => {
    if (!storages.data) return;
    if (!targets.some((s) => s.storage === storage)) setStorage(targets[0]?.storage ?? "");
  }, [storages.data, content, storage, targets]);

  // Prefill the name (and decompression) from what the server says, else from the URL.
  const suggested = meta.data?.filename || (urlError ? "" : filenameFromUrl(url));
  useEffect(() => {
    if (filenameTouched || !suggested) return;
    const split = splitCompression(suggested);
    setFilename(split.filename);
    setCompression(split.compression ?? "");
    if (!contentTouched) {
      const c = contentForFilename(split.filename);
      if (c && downloadTargets(all, c).length > 0) setContent(c);
    }
  }, [suggested, filenameTouched]);

  const check = validateFilename(filename, content);
  const existing = useStorageContentOf(open ? node : undefined, storage || undefined, content);
  const exists = !check.error && existing.data?.some((v) => parseVolid(v.volid).name === check.normalized);

  const checksum = cleanChecksum(checksumText);
  const checksumError = validateChecksum(checksum, algorithm);
  const size = toNum(meta.data?.size);
  const avail = toNum(target?.avail);
  const tooBig = size !== undefined && avail !== undefined && size > avail;

  const access = useDownloadAccess("url", node, storage || undefined);
  const block = mutationBlock(me) ?? access;
  const formBlock =
    block ??
    urlError ??
    check.error ??
    checksumError ??
    (!storage ? "No storage" : undefined) ??
    (exists ? "exists" : undefined) ??
    (tooBig ? "too big" : undefined);

  const pickPreset = (p: IsoPreset) => {
    setPreset(p);
    setUrl(p.url);
    setContent("iso");
    setContentTouched(true);
    setFilenameTouched(false);
    setAlgorithm(p.algorithm);
    setChecksumText("");
    setError(undefined);
  };

  const submit = async () => {
    if (formBlock) return;
    setBusy(true);
    setError(undefined);
    setFieldErrors({});
    const body: Params = { url: url.trim(), filename: check.normalized, content };
    if (checksum) {
      body.checksum = checksum;
      body["checksum-algorithm"] = algorithm;
    }
    if (content === "iso" && compression) body.compression = compression;
    if (!verify) body["verify-certificates"] = false;
    try {
      await runTask(`Download ${check.normalized}`, () => pve.post(pvePath("nodes", node, "storage", storage, "download-url"), body), {
        rethrow: true,
      });
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 403 && !/read-only/i.test(e.message))
        setError(
          `Proxmox refused: ${errorMessage(e)}. The API token needs Datastore.AllocateTemplate on /storage/${storage} and Sys.Audit + Sys.Modify on / (or Sys.AccessNetwork on /nodes/${node}).`,
        );
      else setError(errorMessage(e));
      if (e instanceof ApiError && e.errors) setFieldErrors(e.errors);
    } finally {
      setBusy(false);
    }
  };

  const storageOptions = targets.map((s) => ({
    value: s.storage,
    label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}`,
  }));

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title="Download from URL"
      subtitle={`Proxmox fetches the file onto ${storage || "a storage"} on ${node}`}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" full loading={busy} disabled={!!formBlock} icon={<Download size={18} aria-hidden />} onClick={() => void submit()}>
            Download
          </Button>
        </div>
      }
    >
      <div className="space-y-4 pb-2">
        {block && <Notice tone="blocked">{block}</Notice>}
        {error && <Notice tone="warn" copyable>{error}</Notice>}

        {content === "iso" && (
          <div>
            <div className="mb-1.5 text-13 font-medium text-fg-2">Common images</div>
            <div className="no-scrollbar -mx-gutter -my-0.5 flex gap-2 overflow-x-auto px-gutter py-1">
              {ISO_PRESETS.map((p) => (
                <Chip key={p.id} selected={preset?.id === p.id} onClick={() => pickPreset(p)}>
                  {p.name}
                </Chip>
              ))}
            </div>
          </div>
        )}

        <TextField
          label="URL"
          value={url}
          onChange={(v) => {
            setUrl(v);
            if (preset && v !== preset.url) setPreset(undefined);
          }}
          placeholder="https://…/image.iso"
          error={url && urlError ? urlError : fieldErrors.url}
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          mono
          hint={
            urlError ? undefined : meta.isFetching ? (
              <span className="inline-flex items-center gap-1.5">
                <LoaderCircle size={13} className="animate-spin" aria-hidden /> Asking the server…
              </span>
            ) : meta.isError ? (
              <span tabIndex={-1} className="select-text text-warn">
                {errorMessage(meta.error)}.{" "}
                {preset ? (
                  <>
                    This version may be gone: see <ExtLink href={preset.releasesUrl}>the release page</ExtLink>.
                  </>
                ) : (
                  "Check the address."
                )}
              </span>
            ) : meta.data ? (
              <span className="num">
                {[size !== undefined ? formatBytes(size) : "Size unknown", meta.data.mimetype].filter(Boolean).join(" · ")}
              </span>
            ) : undefined
          }
        />

        {preset && (
          <p className="text-13 leading-snug text-fg-2">
            {preset.name} {preset.version}: {preset.note}. Copy its {preset.algorithm.toUpperCase()} checksum from the{" "}
            <ExtLink href={preset.checksumsUrl}>official list</ExtLink> into the field below.
          </p>
        )}

        {contentItems.length > 1 && (
          <Segmented
            label="Content type"
            className="flex w-full"
            items={contentItems}
            value={content}
            onChange={(v) => {
              setContent(v);
              setContentTouched(true);
            }}
          />
        )}

        <Select
          label="Storage"
          value={storage}
          onChange={setStorage}
          options={storageOptions}
          disabled={storageOptions.length === 0}
          error={tooBig ? `The file (${formatBytes(size)}) is larger than the free space.` : fieldErrors.storage}
          hint={
            storages.data && targets.length === 0
              ? `No storage on ${node} holds ${contentLabel(content, true).toLowerCase()}.`
              : undefined
          }
        />

        <TextField
          label="File name"
          value={filename}
          onChange={(v) => {
            setFilename(v);
            setFilenameTouched(true);
          }}
          error={
            filename || filenameTouched
              ? (check.error ??
                (exists ? `${check.normalized} is already on ${storage}. Proxmox does not overwrite files: pick another name or delete it first.` : undefined) ??
                fieldErrors.filename)
              : undefined
          }
          hint={
            check.normalized && check.normalized !== filename.trim() && !check.error
              ? `Saved as ${check.normalized}`
              : `Ends in ${CONTENT_EXTENSIONS[content]}`
          }
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          mono
        />

        {content === "iso" && compression && (
          <Select
            label="Decompress after download"
            value={compression}
            onChange={(v) => setCompression(v)}
            options={[{ value: "", label: "No, keep as is" }, ...COMPRESSIONS.map((c) => ({ value: c, label: c }))]}
          />
        )}

        <div className="grid grid-cols-[1fr_124px] gap-2">
          <TextField
            label="Checksum (optional)"
            value={checksumText}
            onChange={(v) => {
              setChecksumText(v);
              const a = algorithmForChecksum(cleanChecksum(v));
              if (a) setAlgorithm(a);
            }}
            placeholder="Paste here"
            error={checksumError ?? fieldErrors.checksum}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            mono
          />
          <Select
            label="Algorithm"
            value={algorithm}
            onChange={setAlgorithm}
            options={CHECKSUM_ALGORITHMS.map((a) => ({ value: a, label: a.toUpperCase() }))}
          />
        </div>
        <p className="-mt-2 text-xs leading-snug text-fg-3">
          With a checksum Proxmox verifies the file and deletes it when it does not match.
        </p>

        <Switch
          label="Verify TLS certificates"
          description={verify ? "Recommended" : "Only for servers you trust: the download can be tampered with."}
          checked={verify}
          onChange={setVerify}
        />
      </div>
    </BottomSheet>
  );
}
