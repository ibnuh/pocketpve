import { Box, Download, ExternalLink, PackageOpen, SearchX, SquareTerminal } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import { useDebouncedUrlParam, useUrlParam } from "../components/node/url.ts";
import { Notice } from "../components/guest/shared.tsx";
import { OciImagePanel } from "../components/storage/OciImagePanel.tsx";
import { pve, pvePath } from "../lib/api.ts";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useAplinfo, useDownloadAccess, useStorageContentOf } from "../lib/download-queries.ts";
import { applianceTitle, downloadTargets, groupAppliances, safeInfoPage, sectionLabel, templatesOnStorage } from "../lib/downloads.ts";
import type { Appliance } from "../lib/downloads.ts";
import { formatBytes } from "../lib/format.ts";
import { mutationBlock, selectedNodeName, useNodeName, useSession } from "../lib/queries.ts";
import { storageReads, toNum, useNodeStorages } from "../lib/storage-queries.ts";
import { runTask } from "../lib/tasks.ts";
import {
  BottomSheet,
  Button,
  Card,
  EmptyState,
  ErrorState,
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
  const download = () => {
    onClose();
    void runTask(`Download ${a.template}`, () => pve.post(pvePath("nodes", node, "aplinfo"), { storage, template: a.template }));
  };
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      pad="none"
      title={applianceTitle(a)}
      subtitle={<span className="font-mono">{a.template}</span>}
      footer={
        present ? (
          <Button variant="primary" full icon={<Box size={18} aria-hidden />} disabled={!!block} to={`/guests/new/ct?template=${encodeURIComponent(`${storage}:vztmpl/${a.template}`)}`}>
            New container from it
          </Button>
        ) : (
          <Button variant="primary" full icon={<Download size={18} aria-hidden />} disabled={!!block || !storage} onClick={download}>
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
  const target = targets.find((s) => s.storage === storage);

  return (
    <Page
      desk
      back="/storage"
      title="CT templates"
      subtitle={tab === "oci" ? `Docker/OCI images on ${node}` : apl.data ? <span className="num">{total} available on {node}</span> : apl.isError ? undefined : ""}
      toolbar={
        <>
          <Tabs label="Template sources" items={[...TABS]} value={tab} onChange={setTab} />
          {tab === "catalogue" && (total > 0 || apl.isPending) && (
            <div className="px-gutter py-2 desk:px-4">
              <SearchInput value={q} onChange={setQ} onBlur={flushQ} placeholder="Name, OS, description" label="Search templates" />
            </div>
          )}
        </>
      }
    >
      {tab === "oci" ? (
        <OciImagePanel node={node ?? ""} storage={storage} onStorage={(v) => setStorageParam(v)} targets={targets} storagesLoaded={!!storages.data} />
      ) : (
      <>
      <Section>
        <Select
          label="Download to"
          value={storage}
          onChange={(v) => setStorageParam(v)}
          options={targets.map((s) => ({
            value: s.storage,
            label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}`,
          }))}
          disabled={targets.length === 0}
          hint={
            // A blank line while the storages load: the hint would push the list down.
            !storages.data && !storages.isError
              ? "\u00a0"
              : storages.data && targets.length === 0
              ? `No active storage on ${node} holds container templates.`
              : target
                ? `${present.size} ${present.size === 1 ? "template" : "templates"} on ${storage}`
                : undefined
          }
        />
        {block && <Notice tone="blocked" className="mt-3">{block}</Notice>}
      </Section>

      {!apl.data ? (
        apl.isError ? (
          <ErrorState error={apl.error} onRetry={() => void apl.refetch()} retrying={apl.isFetching} />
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
      <DockSpacer />
    </Page>
  );
}
