import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { DockSpacer } from "../components/node/DockSpacer.tsx";
import {
  CoresStepper,
  DiskFields,
  FormSection,
  MemoryStepper,
  ReviewSheet,
  VmidField,
  scrollToFirstError,
  useNewVmid,
  useNodeLimits,
} from "../components/guest/CreateParts.tsx";
import { OS_TYPES, VM_CPU, bridgesOf, diskSizeError, dnsNameError, needsTpm, roomiestStorage, storagesFor, vmBody, volumeFile } from "../components/guest/create.ts";
import type { Bios, OsType } from "../components/guest/create.ts";
import { formatMiB } from "../components/guest/resources.ts";
import { Notice } from "../components/guest/shared.tsx";
import { pve, pvePath } from "../lib/api.ts";
import { useContentOnStorages } from "../lib/download-queries.ts";
import { formatBytes } from "../lib/format.ts";
import { useNetwork } from "../lib/node-queries.ts";
import { mutationBlock, useNodeName, useSession } from "../lib/queries.ts";
import { toNum, useNodeStorages } from "../lib/storage-queries.ts";
import { Button, Page, Segmented, Select, Switch, TextField } from "../components/ui/index.ts";

const NO_ISO = "";

/**
 * New virtual machine: one scrolling form in sections with PVE's wizard defaults (q35,
 * x86-64-v2-AES, virtio-scsi-single with an iothread disk, virtio NIC, agent on), a review
 * sheet, then `POST nodes/<node>/qemu` through runTask.
 */
export default function NewVm() {
  const me = useSession();
  const node = useNodeName();
  const storagesQ = useNodeStorages(node);
  const net = useNetwork(node);
  const limits = useNodeLimits(node);
  const vmid = useNewVmid();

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

  const [name, setName] = useState("");
  const [iso, setIso] = useState(NO_ISO);
  const [ostype, setOstype] = useState<OsType>("l26");
  const [bios, setBios] = useState<Bios>("seabios");
  const [cores, setCores] = useState(2);
  const [memory, setMemory] = useState(2048);
  const [storage, setStorage] = useState("");
  const [diskGiB, setDiskGiB] = useState(32);
  const [bridge, setBridge] = useState("vmbr0");
  const [firewall, setFirewall] = useState(true);
  const [agent, setAgent] = useState(true);
  const [start, setStart] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [review, setReview] = useState(false);

  useEffect(() => {
    if (!storage && diskStores.length) setStorage(roomiestStorage(diskStores));
  }, [storage, diskStores]);
  useEffect(() => {
    if (bridges.length && !bridges.includes(bridge)) setBridge(bridges[0]!);
  }, [bridges, bridge]);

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

  const openReview = () => {
    setAttempted(true);
    if (invalid) scrollToFirstError();
    else setReview(true);
  };

  return (
    <Page back="/guests" title="New virtual machine" subtitle={node ? `on ${node}` : undefined}>
      {block && (
        <Notice tone="blocked" className="mb-4">
          {block}
        </Notice>
      )}

      <FormSection title="Identity">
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
      </FormSection>

      <FormSection title="System">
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
              {isoStores.length === 0 ? "No storage here holds ISO images. " : isos.length === 0 && storagesQ.data ? "No ISO image on this node yet. " : ""}
              <Link to="/storage/library/iso" className="font-medium text-accent">
                ISO images
              </Link>
            </>
          }
        />
        <Select label="Guest OS" value={ostype} onChange={pickOs} options={OS_TYPES} />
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

      <FormSection title="Resources">
        <CoresStepper value={cores} onChange={setCores} max={limits.cpus} />
        <MemoryStepper value={memory} onChange={setMemory} max={limits.memMiB} min={128} hint={`The host has ${formatMiB(limits.memMiB)} of RAM.`} />
      </FormSection>

      <FormSection title="Disk">
        <DiskFields
          storages={diskStores}
          storage={storage}
          onStorage={setStorage}
          sizeGiB={diskGiB}
          onSize={setDiskGiB}
          storageError={attempted ? errors.storage : undefined}
          emptyHint={`No storage on ${node ?? "this node"} holds VM disks.`}
          extraGiB={bios === "ovmf" ? 1 : 0}
        />
      </FormSection>

      <FormSection title="Network">
        <Select label="Bridge" value={bridge} onChange={setBridge} options={(bridges.length ? bridges : [bridge]).map((b) => ({ value: b, label: b }))} hint="VirtIO network card." />
        <Switch label="Firewall" description="Apply the VM's Proxmox firewall rules to this card." checked={firewall} onChange={setFirewall} />
      </FormSection>

      <FormSection title="Finish">
        <Switch label="QEMU guest agent" description="Lets Proxmox see the VM's IP addresses and shut it down cleanly. Install qemu-guest-agent inside." checked={agent} onChange={setAgent} />
        <Switch label="Start after creating" description={iso ? "Boot from the install media right away." : "Boot the VM as soon as it is created."} checked={start} onChange={setStart} />
      </FormSection>

      <Button variant="primary" size="lg" full disabled={!!block} onClick={openReview}>
        Review
      </Button>
      {attempted && invalid && (
        <p role="alert" className="mt-2 text-center text-13 text-err">
          Fix the marked fields first.
        </p>
      )}
      <div className="h-6" aria-hidden />
      <DockSpacer />

      <ReviewSheet
        open={review}
        onClose={() => setReview(false)}
        title={`Create VM ${vmid.vmid ?? ""}`}
        vmid={vmid.vmid}
        node={node ?? ""}
        createLabel={`Create VM ${vmid.vmid ?? ""}`}
        taskLabel={`Create VM ${vmid.vmid ?? ""}${name.trim() ? ` (${name.trim()})` : ""}`}
        send={() => pve.post<string>(pvePath("nodes", node ?? "", "qemu"), vmBody(form))}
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
