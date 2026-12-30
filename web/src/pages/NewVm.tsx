import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import {
  CoresStepper,
  CreateBar,
  CreateLayout,
  CreateSummary,
  DraftNote,
  DiskFields,
  FormJumpStrip,
  FormSection,
  HostHeadroom,
  MemoryStepper,
  Pair,
  PresetStrip,
  Restartable,
  ReviewSheet,
  VmidField,
  scrollToFirstError,
  useNewVmid,
  useNodeLimits,
} from "../components/guest/CreateParts.tsx";
import type { CreatePreset, JumpSection } from "../components/guest/CreateParts.tsx";
import { OS_TYPES, VM_CPU, bridgesOf, diskSizeError, dnsNameError, needsTpm, roomiestStorage, storagesFor, vmBody, volumeFile } from "../components/guest/create.ts";
import type { Bios, OsType } from "../components/guest/create.ts";
import { formatMiB } from "../components/guest/resources.ts";
import { Notice } from "../components/guest/shared.tsx";
import { pve, pvePath } from "../lib/api.ts";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useContentOnStorages } from "../lib/download-queries.ts";
import { formatBytes } from "../lib/format.ts";
import { networkQuery, useNetwork } from "../lib/node-queries.ts";
import { useDesk } from "../lib/media.ts";
import { dropDraft, hasDraft, useDraftField } from "../lib/drafts.ts";
import { mutationBlock, selectedNodeName, useNodeName, useSession } from "../lib/queries.ts";
import { storageReads, toNum, useNodeStorages } from "../lib/storage-queries.ts";
import { ErrorState, Meta, Page, Segmented, Select, Switch, TextField } from "../components/ui/index.ts";

const NO_ISO = "";

interface VmPreset extends CreatePreset {
  cores: number;
  memory: number;
  diskGiB: number;
  ostype: OsType;
  bios: Bios;
}

const VM_PRESETS: readonly VmPreset[] = [
  { id: "minimal-linux", title: "Minimal Linux", spec: ["1 core", "1 GiB", "16 GiB"], note: "SeaBIOS", cores: 1, memory: 1024, diskGiB: 16, ostype: "l26", bios: "seabios" },
  { id: "linux-server", title: "Linux Server", spec: ["2 cores", "2 GiB", "32 GiB"], note: "SeaBIOS", cores: 2, memory: 2048, diskGiB: 32, ostype: "l26", bios: "seabios" },
  { id: "docker-app", title: "Docker / App", spec: ["4 cores", "8 GiB", "64 GiB"], note: "UEFI", cores: 4, memory: 8192, diskGiB: 64, ostype: "l26", bios: "ovmf" },
  { id: "windows-11", title: "Windows 11", spec: ["4 cores", "8 GiB", "64 GiB"], note: "UEFI + TPM", cores: 4, memory: 8192, diskGiB: 64, ostype: "win11", bios: "ovmf" },
];

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), networkQuery(node), ...libraryReads(node, "iso")] : [];
};

/**
 * New virtual machine: one scrolling form in sections with PVE's wizard defaults (q35,
 * x86-64-v2-AES, virtio-scsi-single with an iothread disk, virtio NIC, agent on), a review
 * sheet, then `POST nodes/<node>/qemu` through runTask.
 */
export default function NewVm() {
  return <Restartable draft="vm" Form={NewVmForm} />;
}

function NewVmForm({ onStartOver }: { onStartOver: () => void }) {
  const [restored] = useState(() => hasDraft("vm"));
  const me = useSession();
  const desk = useDesk();
  const node = useNodeName();
  const storagesQ = useNodeStorages(node);
  const net = useNetwork(node);
  const limits = useNodeLimits(node);
  const vmid = useNewVmid("vm");

  const isoStores = useMemo(() => storagesFor(storagesQ.data, "iso").map((s) => s.storage), [storagesQ.data]);
  const isoQs = useContentOnStorages(node, isoStores, "iso");
  const isos = useMemo(
    () =>
      isoQs
        .flatMap((q) => q.data ?? [])
        .map((v) => ({ volid: v.volid, size: toNum(v.size) }))
        .sort((a, b) => volumeFile(a.volid).localeCompare(volumeFile(b.volid), undefined, { numeric: true })),
    [isoQs],
  );
  const diskStores = useMemo(() => storagesFor(storagesQ.data, "images"), [storagesQ.data]);
  const bridges = useMemo(() => bridgesOf(net.data), [net.data]);

  const [name, setName] = useDraftField("vm", "name", "");
  const [iso, setIso] = useDraftField("vm", "iso", NO_ISO);
  const [ostype, setOstype] = useDraftField<OsType>("vm", "ostype", "l26");
  const [bios, setBios] = useDraftField<Bios>("vm", "bios", "seabios");
  const [cores, setCores] = useDraftField("vm", "cores", 2);
  const [memory, setMemory] = useDraftField("vm", "memory", 2048);
  const [storage, setStorage, fillStorage] = useDraftField("vm", "storage", "");
  const [diskGiB, setDiskGiB] = useDraftField("vm", "diskGiB", 32);
  const [bridge, setBridge, fillBridge] = useDraftField("vm", "bridge", "vmbr0");
  const [firewall, setFirewall] = useDraftField("vm", "firewall", true);
  const [agent, setAgent] = useDraftField("vm", "agent", true);
  const [start, setStart] = useDraftField("vm", "start", false);
  const [attempted, setAttempted] = useState(false);
  const [review, setReview] = useState(false);

  useEffect(() => {
    if (diskStores.length && !diskStores.some((d) => d.storage === storage)) fillStorage(roomiestStorage(diskStores));
  }, [storage, diskStores, fillStorage]);
  // A draft can name an ISO that has been deleted since. Only a complete list can tell.
  const isosKnown = !!storagesQ.data && isoQs.every((q) => q.isSuccess);
  useEffect(() => {
    if (isosKnown && iso && !isos.some((i) => i.volid === iso)) setIso(NO_ISO);
  }, [isosKnown, iso, isos, setIso]);
  useEffect(() => {
    if (bridges.length && !bridges.includes(bridge)) fillBridge(bridges[0]!);
  }, [bridges, bridge, fillBridge]);

  const pickOs = (v: OsType) => {
    setOstype(v);
    // Windows 11 needs UEFI (and a TPM, added with it).
    if (v === "win11") setBios("ovmf");
  };

  const block = mutationBlock(me, vmid.vmid);
  const errors = {
    vmid: vmid.error,
    name: dnsNameError(name, false),
    storage: storage ? undefined : "Pick a storage.",
    disk: diskSizeError(diskGiB),
    bridge: bridge ? undefined : "Pick a bridge.",
  };
  const invalid = Object.values(errors).some(Boolean);
  const form = { vmid: vmid.vmid ?? 0, name, iso, ostype, bios, cores, memory, storage, diskGiB, bridge, firewall, agent, start };
  const tpm = needsTpm(form);
  const picked = diskStores.find((s) => s.storage === storage);

  const clampCores = (c: number) => Math.max(1, Math.min(c, limits.cpus));
  const clampMem = (m: number) => Math.max(128, Math.min(m, limits.memMiB));
  const activePreset = VM_PRESETS.find(
    (p) =>
      cores === clampCores(p.cores) &&
      memory === clampMem(p.memory) &&
      diskGiB === p.diskGiB &&
      ostype === p.ostype &&
      bios === p.bios,
  )?.id;
  const applyPreset = (id: string) => {
    const p = VM_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setCores(clampCores(p.cores));
    setMemory(clampMem(p.memory));
    setDiskGiB(p.diskGiB);
    setOstype(p.ostype);
    setBios(p.bios);
  };

  // Until the storages are here and one of them is picked.
  const storageLoading = !storagesQ.data || (diskStores.length > 0 && !picked);

  const jumpSections: JumpSection[] = useMemo(
    () => [
      {
        id: "vm-identity",
        label: "Identity",
        // No mark for what is still being loaded: it would come and go, moving the strip.
        status: (errors.vmid && !vmid.loading) || errors.name ? (attempted || name || vmid.text ? "error" : "incomplete") : "ok",
      },
      { id: "vm-system", label: "System", status: "ok" },
      { id: "vm-resources", label: "Resources", status: "ok" },
      {
        id: "vm-disk",
        label: "Disk",
        status: (errors.storage && !storageLoading) || errors.disk ? (attempted ? "error" : "incomplete") : "ok",
      },
      {
        id: "vm-network",
        label: "Network",
        status: errors.bridge ? (attempted ? "error" : "incomplete") : "ok",
      },
      { id: "vm-finish", label: "Finish", status: "ok" },
    ],
    [errors.vmid, errors.name, errors.storage, errors.disk, errors.bridge, attempted, name, vmid.text, vmid.loading, storageLoading],
  );

  const openReview = () => {
    setAttempted(true);
    if (invalid) scrollToFirstError();
    else setReview(true);
  };

  const headroom = <HostHeadroom node={node} cores={cores} memoryMiB={memory} storage={picked} diskGiB={diskGiB} extraGiB={bios === "ovmf" ? 1 : 0} />;
  const createBar = (
    <CreateBar
      summary={<Meta items={[`${cores} ${cores === 1 ? "core" : "cores"}`, formatMiB(memory), `${diskGiB} GiB`]} />}
      invalid={attempted && invalid}
      disabled={!!block}
      onReview={openReview}
    />
  );
  const summary = (
    <>
      <CreateSummary
        items={[
          { label: "Install media", value: iso ? <span title={volumeFile(iso)}>{volumeFile(iso)}</span> : "None", mono: !!iso },
          { label: "Name", value: name.trim(), mono: true },
          { label: "VMID", value: vmid.text, mono: true },
          { label: "Cores", value: cores },
          { label: "Memory", value: formatMiB(memory) },
          { label: "Disk", value: `${diskGiB} GiB${storage ? ` on ${storage}` : ""}` },
          { label: "Network", value: `${bridge}${firewall ? ", firewall" : ""}`, mono: true },
        ]}
      />
      {headroom}
    </>
  );

  // Without the storages there is nothing to pick a disk from.
  if (!storagesQ.data && storagesQ.isError) {
    return (
      <Page back="/guests" parent={{ label: "Guests", to: "/guests" }} title="New virtual machine">
        <ErrorState error={storagesQ.error} onRetry={() => void storagesQ.refetch()} retrying={storagesQ.isFetching} />
      </Page>
    );
  }

  return (
    <Page back="/guests" parent={{ label: "Guests", to: "/guests" }} title="New virtual machine" subtitle={node ? `on ${node}` : undefined} desk toolbar={desk ? undefined : <FormJumpStrip sections={jumpSections} />}>
      <CreateLayout aside={summary} action={createBar}>
      {block && (
        <Notice tone="blocked" className="mb-4">
          {block}
        </Notice>
      )}

      {restored && <DraftNote onStartOver={onStartOver} />}
      <PresetStrip presets={VM_PRESETS} activeId={activePreset} onSelect={applyPreset} />
      {!desk && headroom}

      <FormSection id="vm-identity" title="Identity">
        <Pair>
          <VmidField v={vmid} show={attempted} />
          <TextField
            label="Name (optional)"
            value={name}
            onChange={setName}
            error={attempted || name ? errors.name : undefined}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            mono
          />
        </Pair>
      </FormSection>

      <FormSection id="vm-system" title="System">
        <Pair>
          <Select
            label="Install media"
            value={iso}
            onChange={setIso}
            options={[
              { value: NO_ISO, label: "None (no CD drive)" },
              ...isos.map((i) => ({ value: i.volid, label: `${volumeFile(i.volid)}${i.size !== undefined ? ` (${formatBytes(i.size)})` : ""}` })),
            ]}
            hint={
              <>
                {!storagesQ.data ? "" : isoStores.length === 0 ? "No storage here holds ISO images. " : isos.length === 0 ? "No ISO image on this node yet. " : ""}
                <Link to="/storage/library/iso" className="tap-area font-medium text-accent">
                  ISO images
                </Link>
              </>
            }
          />
          <Select label="Guest OS" value={ostype} onChange={pickOs} options={OS_TYPES} />
        </Pair>
        <div>
          <div className="mb-1.5 text-13 font-medium text-fg-2">Firmware</div>
          <Segmented<Bios>
            label="Firmware"
            className="flex w-full"
            value={bios}
            onChange={setBios}
            items={[
              { value: "seabios", label: "SeaBIOS" },
              { value: "ovmf", label: "UEFI (OVMF)" },
            ]}
          />
          <p className="mt-1.5 text-13 text-fg-3">
            {bios === "ovmf"
              ? `Adds an EFI disk with Secure Boot keys${tpm ? " and a TPM 2.0" : ""} on the disk's storage.`
              : "Legacy BIOS: works with nearly every OS."}
          </p>
        </div>
        <p className="text-13 text-fg-3">
          Machine q35, CPU type <span className="font-mono">{VM_CPU}</span>, VirtIO SCSI single controller.
        </p>
      </FormSection>

      <FormSection id="vm-resources" title="Resources">
        <Pair>
          <CoresStepper value={cores} onChange={setCores} max={limits.cpus} />
          <MemoryStepper value={memory} onChange={setMemory} max={limits.memMiB} min={128} hint={`The host has ${formatMiB(limits.memMiB)} of RAM.`} />
        </Pair>
      </FormSection>

      <FormSection id="vm-disk" title="Disk">
        <DiskFields
          storages={diskStores}
          storage={storage}
          onStorage={setStorage}
          sizeGiB={diskGiB}
          onSize={setDiskGiB}
          storageError={attempted ? errors.storage : undefined}
          emptyHint={storagesQ.data ? `No storage on ${node ?? "this node"} holds VM disks.` : "Reading the storages…"}
          extraGiB={bios === "ovmf" ? 1 : 0}
        />
      </FormSection>

      <FormSection id="vm-network" title="Network">
        <Pair>
          <Select label="Bridge" value={bridge} onChange={setBridge} options={(bridges.length ? bridges : [bridge]).map((b) => ({ value: b, label: b }))} />
          <Switch className="desk:mt-6" label="Firewall" checked={firewall} onChange={setFirewall} />
        </Pair>
      </FormSection>

      <FormSection id="vm-finish" title="Finish">
        <Pair>
          <Switch label="QEMU guest agent" description="Lets Proxmox see the VM's IP addresses and shut it down cleanly. Install qemu-guest-agent inside." checked={agent} onChange={setAgent} />
          <Switch label="Start after creating" description={iso ? "Boot from the install media right away." : "Boot the VM as soon as it is created."} checked={start} onChange={setStart} />
        </Pair>
      </FormSection>

      {!desk && createBar}
      <DockSpacer />
      </CreateLayout>

      <ReviewSheet
        open={review}
        onClose={() => setReview(false)}
        title={`Create VM ${vmid.vmid ?? ""}`}
        vmid={vmid.vmid}
        node={node ?? ""}
        createLabel={`Create VM ${vmid.vmid ?? ""}`}
        taskLabel={`Create VM ${vmid.vmid ?? ""}${name.trim() ? ` (${name.trim()})` : ""}`}
        send={() =>
          pve.post<string>(pvePath("nodes", node ?? "", "qemu"), vmBody(form)).then((upid) => {
            dropDraft("vm");
            return upid;
          })
        }
        items={[
          { label: "VMID", value: <span className="num">{vmid.vmid}</span> },
          { label: "Name", value: name.trim() || "None", mono: !!name.trim() },
          { label: "Install media", value: iso ? volumeFile(iso) : "None", mono: !!iso, wrap: true },
          { label: "Guest OS", value: OS_TYPES.find((o) => o.value === ostype)?.label },
          { label: "Firmware", value: bios === "ovmf" ? `UEFI (OVMF)${tpm ? " + TPM 2.0" : ""}` : "SeaBIOS" },
          { label: "Machine", value: "q35", mono: true },
          { label: "CPU", value: <span className="num">{cores} {cores === 1 ? "core" : "cores"}, {VM_CPU}</span> },
          { label: "Memory", value: formatMiB(memory) },
          {
            label: "Disk",
            value: (
              <span className="num">
                scsi0, {diskGiB} GiB on {storage}
                {toNum(picked?.avail) !== undefined ? ` (${formatBytes(toNum(picked?.avail))} free)` : ""}
              </span>
            ),
            wrap: true,
          },
          { label: "Network", value: `virtio on ${bridge}${firewall ? ", firewall" : ""}`, mono: true },
          { label: "Guest agent", value: agent ? "On" : "Off" },
          { label: "Start after", value: start ? "Yes" : "No" },
        ]}
      />
    </Page>
  );
}
