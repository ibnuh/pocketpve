import { Eye, EyeOff, PackageOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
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
import {
  DEFAULT_NET,
  bridgesOf,
  credentialErrors,
  ctBody,
  diskSizeError,
  dnsNameError,
  netErrors,
  roomiestStorage,
  sshKeyLines,
  storagesFor,
  templateOptions,
  volumeFile,
} from "../components/guest/create.ts";
import type { Ip4Mode, Ip6Mode, NetForm } from "../components/guest/create.ts";
import { ipText } from "../components/guest/netconfig.ts";
import { formatMiB } from "../components/guest/resources.ts";
import { Notice } from "../components/guest/shared.tsx";
import { pve, pvePath } from "../lib/api.ts";
import type { PageReads } from "../lib/ahead.ts";
import { libraryReads, useContentOnStorages } from "../lib/download-queries.ts";
import { formatBytes } from "../lib/format.ts";
import { networkQuery, useNetwork } from "../lib/node-queries.ts";
import { useDesk } from "../lib/media.ts";
import { dropDraft, hasDraft, keepDraft, useDraftField } from "../lib/drafts.ts";
import { mutationBlock, selectedNodeName, useNodeName, useSession } from "../lib/queries.ts";
import { storageReads, toNum, useNodeStorages } from "../lib/storage-queries.ts";
import { Button, EmptyState, ErrorState, IconButton, Meta, Page, Segmented, Select, Skeleton, Switch, TextField, Textarea } from "../components/ui/index.ts";

interface CtPreset extends CreatePreset {
  cores: number;
  memory: number;
  swap: number;
  diskGiB: number;
}

const CT_PRESETS: readonly CtPreset[] = [
  { id: "micro", title: "Micro", spec: ["1 core", "512 MiB", "8 GiB"], note: "512 MiB swap", cores: 1, memory: 512, swap: 512, diskGiB: 8 },
  { id: "service", title: "Service", spec: ["2 cores", "2 GiB", "16 GiB"], note: "512 MiB swap", cores: 2, memory: 2048, swap: 512, diskGiB: 16 },
  { id: "app-heavy", title: "App / Heavy", spec: ["4 cores", "4 GiB", "32 GiB"], note: "1 GiB swap", cores: 4, memory: 4096, swap: 1024, diskGiB: 32 },
];

/** The template's file under the picker. One line at `desk:`, so that any name is as high as the
 *  placeholder's. */
const FILE = "font-mono [overflow-wrap:anywhere] desk:inline-block desk:max-w-[65%] desk:truncate desk:align-bottom";

export const reads: PageReads = () => {
  const node = selectedNodeName();
  return node ? [...storageReads(node), networkQuery(node), ...libraryReads(node, "vztmpl")] : [];
};

/**
 * New container: one scrolling form in sections (template, identity, access, resources,
 * disk, network), a review sheet with everything that will be sent, then
 * `POST nodes/<node>/lxc` through runTask. Defaults follow PVE's own wizard.
 */
export default function NewContainer() {
  return <Restartable draft="ct" Form={NewContainerForm} />;
}

function NewContainerForm({ onStartOver }: { onStartOver: () => void }) {
  const [restored] = useState(() => hasDraft("ct"));
  const me = useSession();
  const desk = useDesk();
  const node = useNodeName();
  const storagesQ = useNodeStorages(node);
  const net = useNetwork(node);
  const limits = useNodeLimits(node);
  const vmid = useNewVmid("ct");

  const tmplStores = useMemo(() => storagesFor(storagesQ.data, "vztmpl").map((s) => s.storage), [storagesQ.data]);
  const tmplQs = useContentOnStorages(node, tmplStores, "vztmpl");
  const templates = useMemo(
    () =>
      tmplQs
        .flatMap((q) => q.data ?? [])
        .map((v) => v.volid)
        .sort((a, b) => volumeFile(b).localeCompare(volumeFile(a), undefined, { numeric: true })),
    [tmplQs],
  );
  const templatesLoading = !storagesQ.data || tmplQs.some((q) => q.isPending);
  // A storage that cannot be listed may hold the template: "none" would not be true.
  const tmplFailed = tmplQs.filter((q) => q.isError);

  const diskStores = useMemo(() => storagesFor(storagesQ.data, "rootdir"), [storagesQ.data]);
  const bridges = useMemo(() => bridgesOf(net.data), [net.data]);

  const [params] = useSearchParams();
  // `?template=<volid>` from the CT templates page preselects it.
  // Before the draft is read: what the address asks for wins over it.
  useState(() => {
    const asked = params.get("template");
    if (asked) keepDraft("ct", "ostemplate", asked);
  });
  const [ostemplate, setOstemplate, fillOstemplate] = useDraftField("ct", "ostemplate", "");
  const [hostname, setHostname] = useDraftField("ct", "hostname", "");
  const [password, setPassword] = useDraftField("ct", "password", "");
  const [confirm, setConfirm] = useDraftField("ct", "confirm", "");
  const [showPw, setShowPw] = useState(false);
  const [sshKeys, setSshKeys] = useDraftField("ct", "sshKeys", "");
  const [unprivileged, setUnprivileged] = useDraftField("ct", "unprivileged", true);
  const [nesting, setNesting] = useDraftField("ct", "nesting", true);
  const [cores, setCores] = useDraftField("ct", "cores", 1);
  const [memory, setMemory] = useDraftField("ct", "memory", 512);
  const [swap, setSwap] = useDraftField("ct", "swap", 512);
  const [storage, setStorage, fillStorage] = useDraftField("ct", "storage", "");
  const [diskGiB, setDiskGiB] = useDraftField("ct", "diskGiB", 8);
  const [netForm, setNet, fillNet] = useDraftField<NetForm>("ct", "netForm", DEFAULT_NET);
  const [start, setStart] = useDraftField("ct", "start", true);
  const [attempted, setAttempted] = useState(false);
  const [review, setReview] = useState(false);

  // Defaults that arrive with the data, until the user picks something.
  useEffect(() => {
    if (!templatesLoading && templates[0] && !templates.includes(ostemplate)) fillOstemplate(templates[0]);
  }, [ostemplate, templates, templatesLoading, fillOstemplate]);
  useEffect(() => {
    if (diskStores.length && !diskStores.some((d) => d.storage === storage)) fillStorage(roomiestStorage(diskStores));
  }, [storage, diskStores, fillStorage]);
  useEffect(() => {
    if (bridges.length && !bridges.includes(netForm.bridge)) fillNet((n) => ({ ...n, bridge: bridges[0]! }));
  }, [bridges, netForm.bridge, fillNet]);

  const setN = (patch: Partial<NetForm>) => setNet((n) => ({ ...n, ...patch }));
  const block = mutationBlock(me, vmid.vmid);
  const cred = credentialErrors(password, confirm, sshKeys);
  const nErrs = netErrors(netForm);
  const errors = {
    vmid: vmid.error,
    // A draft can name a template that has been deleted since.
    template: templates.includes(ostemplate) ? undefined : "Pick a template.",
    hostname: dnsNameError(hostname, true),
    ...cred,
    storage: storage ? undefined : "Pick a storage.",
    disk: diskSizeError(diskGiB),
    ...nErrs,
  };
  const invalid = Object.values(errors).some(Boolean);
  const show = (key: keyof typeof errors, touched: boolean) => (attempted || touched ? errors[key] : undefined);

  const openReview = () => {
    setAttempted(true);
    if (invalid) scrollToFirstError();
    else setReview(true);
  };

  const keys = sshKeyLines(sshKeys).length;
  const picked = diskStores.find((s) => s.storage === storage);

  const clampCores = (c: number) => Math.max(1, Math.min(c, limits.cpus));
  const clampMem = (m: number) => Math.max(64, Math.min(m, limits.memMiB));
  const clampSwap = (s: number) => Math.max(0, Math.min(s, Math.min(limits.memMiB, 65536)));
  const activePreset = CT_PRESETS.find(
    (p) =>
      cores === clampCores(p.cores) &&
      memory === clampMem(p.memory) &&
      swap === clampSwap(p.swap) &&
      diskGiB === p.diskGiB,
  )?.id;
  const applyPreset = (id: string) => {
    const p = CT_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setCores(clampCores(p.cores));
    setMemory(clampMem(p.memory));
    setSwap(clampSwap(p.swap));
    setDiskGiB(p.diskGiB);
  };

  const hasNetErr = Boolean(errors.bridge || errors.address4 || errors.gateway4 || errors.address6 || errors.gateway6);
  const netTouched = Boolean(netForm.address4 || netForm.gateway4 || netForm.address6 || netForm.gateway6);
  const hasCredErr = Boolean(errors.password || errors.confirm || errors.keys);
  const credTouched = Boolean(password || confirm || sshKeys);

  // Loading covers the moment before a default is picked from what arrived.
  const templatePending = templatesLoading || (templates.length > 0 && !templates.includes(ostemplate));
  const storageLoading = !storagesQ.data || (diskStores.length > 0 && !picked);

  const jumpSections: JumpSection[] = useMemo(
    () => [
      {
        id: "ct-template",
        label: "Template",
        // No mark for what is still being loaded: it would come and go, moving the strip.
        status: errors.template && !templatePending ? (attempted ? "error" : "incomplete") : "ok",
      },
      {
        id: "ct-identity",
        label: "Identity",
        status: errors.vmid || errors.hostname ? (attempted || hostname ? "error" : "incomplete") : "ok",
      },
      {
        id: "ct-access",
        label: "Access",
        status: hasCredErr ? (attempted || credTouched ? "error" : "incomplete") : "ok",
      },
      { id: "ct-resources", label: "Resources", status: "ok" },
      {
        id: "ct-disk",
        label: "Disk",
        status: (errors.storage && !storageLoading) || errors.disk ? (attempted ? "error" : "incomplete") : "ok",
      },
      {
        id: "ct-network",
        label: "Network",
        status: hasNetErr ? (attempted || netTouched ? "error" : "incomplete") : "ok",
      },
      { id: "ct-finish", label: "Finish", status: "ok" },
    ],
    [errors.template, errors.vmid, errors.hostname, errors.storage, errors.disk, hasCredErr, credTouched, hasNetErr, netTouched, attempted, hostname, templatePending, storageLoading],
  );

  const headroom = <HostHeadroom node={node} cores={cores} memoryMiB={memory} storage={picked} diskGiB={diskGiB} />;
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
          { label: "Template", value: ostemplate && <span title={volumeFile(ostemplate)}>{volumeFile(ostemplate)}</span>, mono: true },
          { label: "Hostname", value: hostname.trim(), mono: true },
          { label: "VMID", value: vmid.text, mono: true },
          { label: "Cores", value: cores },
          { label: "Memory", value: swap ? `${formatMiB(memory)} + ${formatMiB(swap)} swap` : formatMiB(memory) },
          { label: "Disk", value: `${diskGiB} GiB${storage ? ` on ${storage}` : ""}` },
          { label: "Network", value: `${netForm.bridge}, ${netForm.ip4 === "static" ? netForm.address4 || "static IPv4" : netForm.ip4 === "dhcp" ? "DHCP" : "no IPv4"}`, mono: true },
        ]}
      />
      {headroom}
    </>
  );

  // Without the storages there is nothing to pick a disk or a template from.
  if (!storagesQ.data && storagesQ.isError) {
    return (
      <Page back="/guests" parent={{ label: "Guests", to: "/guests" }} title="New container">
        <ErrorState error={storagesQ.error} onRetry={() => void storagesQ.refetch()} retrying={storagesQ.isFetching} />
      </Page>
    );
  }

  return (
    <Page back="/guests" parent={{ label: "Guests", to: "/guests" }} title="New container" subtitle={node ? `on ${node}` : undefined} desk toolbar={desk ? undefined : <FormJumpStrip sections={jumpSections} />}>
      <CreateLayout aside={summary} action={createBar}>
      {block && (
        <Notice tone="blocked" className="mb-4">
          {block}
        </Notice>
      )}

      {restored && <DraftNote onStartOver={onStartOver} />}
      <PresetStrip presets={CT_PRESETS} activeId={activePreset} onSelect={applyPreset} />
      {!desk && headroom}

      <FormSection id="ct-template" title="Template">
        {templatePending ? (
          // Label, field and hint as the picker has them. The invisible file name is of the
          // usual length, so the hint wraps as the real one will.
          <div role="status" aria-label="Loading">
            <div className="mb-1.5 text-13 font-medium text-fg-2">Template</div>
            <Skeleton className="h-field w-full" />
            <p className="invisible mt-1.5 text-13" aria-hidden>
              <span className={FILE}>debian-12-standard_12.7-1_amd64.tar.zst</span> on local. <span className="font-medium">More templates</span>
            </p>
          </div>
        ) : templates.length === 0 && tmplFailed[0] ? (
          <ErrorState error={tmplFailed[0].error} onRetry={() => tmplFailed.forEach((q) => void q.refetch())} retrying={tmplFailed.some((q) => q.isFetching)} />
        ) : templates.length === 0 ? (
          <EmptyState
            icon={<PackageOpen size={22} aria-hidden />}
            title="No container templates"
            description={`No storage on ${node ?? "this node"} holds a template yet. Download one first.`}
            action={<Button to="/storage/library/templates">Get templates</Button>}
          />
        ) : (
          <Select
            label="Template"
            value={ostemplate}
            onChange={setOstemplate}
            options={templateOptions(templates)}
            error={show("template", false)}
            hint={
              <>
                <span className={FILE} title={volumeFile(ostemplate)}>{volumeFile(ostemplate)}</span> on {ostemplate.split(":")[0]}.{" "}
                <Link to="/storage/library/templates" className="tap-area font-medium text-accent">
                  More templates
                </Link>
              </>
            }
          />
        )}
      </FormSection>

      <FormSection id="ct-identity" title="Identity">
        <Pair>
          <VmidField v={vmid} show={attempted} />
          <TextField
            label="Hostname"
            value={hostname}
            onChange={setHostname}
            error={show("hostname", hostname !== "")}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            mono
          />
        </Pair>
      </FormSection>

      <FormSection id="ct-access" title="Access">
        <Pair>
          <TextField
            label="Root password"
            type={showPw ? "text" : "password"}
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            error={show("password", password !== "")}
            hint="At least 5 characters. Optional with an SSH key."
            trailing={
              <IconButton label={showPw ? "Hide password" : "Show password"} icon={showPw ? <EyeOff size={18} /> : <Eye size={18} />} onClick={() => setShowPw((v) => !v)} />
            }
          />
          {password !== "" && (
            <TextField
              label="Confirm password"
              type={showPw ? "text" : "password"}
              value={confirm}
              onChange={setConfirm}
              autoComplete="new-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              error={show("confirm", confirm !== "")}
            />
          )}
        </Pair>
        <Textarea
          label="SSH public keys (optional)"
          value={sshKeys}
          onChange={setSshKeys}
          rows={3}
          mono
          placeholder="ssh-ed25519 AAAA… you@phone"
          error={show("keys", sshKeys !== "")}
          hint="One key per line, added to root's authorized_keys."
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <Pair>
          <Switch
            label="Unprivileged container"
            description="Root inside is not root on the host. Leave on unless the container needs host devices or NFS mounts."
            checked={unprivileged}
            onChange={setUnprivileged}
          />
          <Switch label="Nesting" description="Lets systemd and Docker run properly inside. PVE turns it on for new containers." checked={nesting} onChange={setNesting} />
        </Pair>
      </FormSection>

      <FormSection id="ct-resources" title="Resources">
        <Pair>
          <CoresStepper value={cores} onChange={setCores} max={limits.cpus} hint={limits.cpuHint} />
          <MemoryStepper value={memory} onChange={setMemory} max={limits.memMiB} hint={limits.memHint} />
          <MemoryStepper label="Swap" value={swap} onChange={setSwap} min={0} max={Math.min(limits.memMiB, 65536)} />
        </Pair>
      </FormSection>

      <FormSection id="ct-disk" title="Root disk">
        <DiskFields
          storages={diskStores}
          storage={storage}
          onStorage={setStorage}
          sizeGiB={diskGiB}
          onSize={setDiskGiB}
          storageError={attempted ? errors.storage : undefined}
          emptyHint={storagesQ.data ? `No storage on ${node ?? "this node"} holds container volumes.` : "Reading the storages…"}
        />
      </FormSection>

      <FormSection id="ct-network" title="Network">
        <Pair>
          <Select
            label="Bridge"
            value={netForm.bridge}
            onChange={(v) => setN({ bridge: v })}
            options={(bridges.length ? bridges : [netForm.bridge]).map((b) => ({ value: b, label: b }))}
            error={show("bridge", false)}
          />
          {desk && <Switch className="desk:mt-6" label="Firewall" checked={netForm.firewall} onChange={(v) => setN({ firewall: v })} />}
        </Pair>
        <div>
          <div className="mb-1.5 text-13 font-medium text-fg-2">IPv4</div>
          <Segmented<Ip4Mode>
            label="IPv4"
            className="flex w-full"
            value={netForm.ip4}
            onChange={(v) => setN({ ip4: v })}
            items={[
              { value: "dhcp", label: "DHCP" },
              { value: "static", label: "Static" },
              { value: "none", label: "None" },
            ]}
          />
        </div>
        {netForm.ip4 === "static" && (
          <Pair>
              <TextField label="IPv4 address" value={netForm.address4} onChange={(v) => setN({ address4: v })} placeholder="192.168.1.20/24" mono error={show("address4", netForm.address4 !== "")} />
              <TextField label="IPv4 gateway (optional)" value={netForm.gateway4} onChange={(v) => setN({ gateway4: v })} placeholder="192.168.1.1" mono error={show("gateway4", netForm.gateway4 !== "")} />
          </Pair>
        )}
        <div>
          <div className="mb-1.5 text-13 font-medium text-fg-2">IPv6</div>
          <Segmented<Ip6Mode>
            label="IPv6"
            className="flex w-full"
            value={netForm.ip6}
            onChange={(v) => setN({ ip6: v })}
            items={[
              { value: "auto", label: "SLAAC" },
              { value: "dhcp", label: "DHCP" },
              { value: "static", label: "Static" },
              { value: "none", label: "None" },
            ]}
          />
        </div>
        {netForm.ip6 === "static" && (
          <Pair>
              <TextField label="IPv6 address" value={netForm.address6} onChange={(v) => setN({ address6: v })} placeholder="2001:db8::20/64" mono error={show("address6", netForm.address6 !== "")} autoCapitalize="off" />
              <TextField label="IPv6 gateway (optional)" value={netForm.gateway6} onChange={(v) => setN({ gateway6: v })} placeholder="2001:db8::1" mono error={show("gateway6", netForm.gateway6 !== "")} autoCapitalize="off" />
          </Pair>
        )}
        {!desk && <Switch label="Firewall" checked={netForm.firewall} onChange={(v) => setN({ firewall: v })} />}
      </FormSection>

      <FormSection id="ct-finish" title="Finish">
        {/* Alone in its card: the padding around it answers too. */}
        <Switch className="relative before:absolute before:-inset-4" label="Start after creating" checked={start} onChange={setStart} />
      </FormSection>

      {!desk && createBar}
      <DockSpacer />
      </CreateLayout>

      <ReviewSheet
        open={review}
        onClose={() => setReview(false)}
        title={`Create CT ${vmid.vmid ?? ""}`}
        vmid={vmid.vmid}
        node={node ?? ""}
        createLabel={`Create CT ${vmid.vmid ?? ""}`}
        taskLabel={`Create CT ${vmid.vmid ?? ""} (${hostname.trim()})`}
        send={() =>
          pve
            .post<string>(
              pvePath("nodes", node ?? "", "lxc"),
              ctBody({ vmid: vmid.vmid ?? 0, ostemplate, hostname, password, sshKeys, unprivileged, nesting, cores, memory, swap, storage, diskGiB, net: netForm, start }),
            )
            .then((upid) => {
              dropDraft("ct");
              return upid;
            })
        }
        items={[
          { label: "VMID", value: <span className="num">{vmid.vmid}</span> },
          { label: "Hostname", value: hostname.trim(), mono: true },
          { label: "Template", value: volumeFile(ostemplate), mono: true, wrap: true },
          { label: "Root password", value: password ? "Set" : "Not set" },
          { label: "SSH keys", value: keys ? `${keys} ${keys === 1 ? "key" : "keys"}` : "None" },
          { label: "Unprivileged", value: unprivileged ? "Yes" : "No" },
          { label: "Nesting", value: nesting ? "On" : "Off" },
          { label: "Cores", value: <span className="num">{cores}</span> },
          { label: "Memory", value: formatMiB(memory) },
          { label: "Swap", value: swap ? formatMiB(swap) : "None" },
          {
            label: "Root disk",
            value: (
              <span className="num">
                {diskGiB} GiB on {storage}
                {toNum(picked?.avail) !== undefined ? ` (${formatBytes(toNum(picked?.avail))} free)` : ""}
              </span>
            ),
            wrap: true,
          },
          { label: "Bridge", value: netForm.bridge, mono: true },
          { label: "IPv4", value: netForm.ip4 === "none" ? "None" : ipText(netForm, 4), mono: netForm.ip4 === "static" },
          { label: "IPv6", value: netForm.ip6 === "none" ? "None" : ipText(netForm, 6), mono: netForm.ip6 === "static" },
          { label: "Firewall", value: netForm.firewall ? "On" : "Off" },
          { label: "Start after", value: start ? "Yes" : "No" },
        ]}
      />
    </Page>
  );
}
