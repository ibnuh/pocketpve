import { ChevronDown, Disc, HardDrive, Network, Pencil } from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { useGuestConfig, useGuestPending } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, parseTags } from "../../lib/guests.ts";
import { Card, ErrorState, Gap, KeyValue, ListRow, Meta, Section, SkeletonRows, Switch, TagList } from "../ui/index.ts";
import { useDesk } from "../../lib/media.ts";
import { useTagStyle } from "../../lib/tag-colors.ts";
import { EditNotesSheet, EditTagsSheet, putConfig } from "./EditSheets.tsx";
import { buildConfigView, describeStartup, pendingChanges } from "./parse.ts";
import type { ParsedDisk, ParsedNet } from "./parse.ts";
import { PendingCard } from "./PendingCard.tsx";
import { EditResourcesSheet, ResizeDiskSheet } from "./ResourceSheets.tsx";
import { movableVolume, unusedVolume } from "./movedisk.ts";
import { resizableDisks } from "./resources.ts";
import { Notice, SectionButton } from "./shared.tsx";
import type { GuestTabProps } from "./shared.tsx";

const DiskSheet = lazy(() => import("./DiskSheets.tsx"));
const NetworkSheet = lazy(() => import("./NetworkSheet.tsx"));
const StartupSheet = lazy(() => import("./StartupSheet.tsx"));

const DISK_KIND: Record<ParsedDisk["kind"], string> = {
  disk: "disk",
  rootfs: "root filesystem",
  mountpoint: "mount point",
  cdrom: "CD/DVD",
  cloudinit: "cloud-init drive",
  efi: "EFI vars",
  tpm: "TPM state",
  unused: "unused",
};

function Pill({ children }: { children: ReactNode }) {
  return <span className="num inline-flex h-[18px] items-center rounded-chip bg-surface-3 px-1.5 text-2xs font-medium text-fg-2">{children}</span>;
}

/** Two-line device row: key + kind + size on top, the long identifier wrapping below. */
function DeviceRow({
  icon,
  name,
  kind,
  right,
  detail,
  note,
  pills,
  onClick,
}: {
  icon: ReactNode;
  name: string;
  kind?: ReactNode;
  right?: ReactNode;
  detail?: ReactNode;
  note?: ReactNode;
  pills: string[];
  /** Makes the row a button that opens its editor. */
  onClick?: () => void;
}) {
  const Box = onClick ? "button" : "div";
  return (
    <Box {...(onClick ? { type: "button" as const, onClick } : {})} className={cx("flex gap-3 px-gutter py-3", onClick && "pressable w-full text-left")}>
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-control bg-surface-2 text-fg-2">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-sm font-medium">{name}</span>
          {kind && <span className="min-w-0 truncate text-xs text-fg-2">{kind}</span>}
          {right !== undefined && <span className="num ml-auto shrink-0 text-sm font-medium">{right}</span>}
        </div>
        {detail && <div {...(onClick ? {} : { tabIndex: -1 })} className={cx("num mt-0.5 break-all font-mono text-13 leading-snug text-fg-2", !onClick && "select-text")}>{detail}</div>}
        {note && <div {...(onClick ? {} : { tabIndex: -1 })} className={cx("num mt-0.5 break-words text-13 leading-snug text-fg-2", !onClick && "select-text")}>{note}</div>}
        {pills.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {pills.map((p) => (
              <Pill key={p}>{p}</Pill>
            ))}
          </div>
        )}
      </div>
      {onClick && <Pencil size={16} className="mt-2 shrink-0 text-fg-3" aria-hidden />}
    </Box>
  );
}

/** A device on one line, for the `desk:` columns: name, what it is, size or bridge, edit. It
 *  wraps rather than cuts, so nothing is hidden. */
function CompactRow({ name, mono, right, onClick, label, children }: {
  name: ReactNode;
  mono?: boolean;
  right?: ReactNode;
  /** Makes the row a button that opens its editor. */
  onClick?: (() => void) | undefined;
  /** What that button does, for screen readers. */
  label?: string | undefined;
  children: ReactNode;
}) {
  const inner = (
    <>
      <span className={cx("w-24 shrink-0 text-sm font-medium", mono && "font-mono")}>{name}</span>
      <span {...(onClick ? {} : { tabIndex: -1 })} className={cx("num min-w-0 flex-1 text-13 leading-snug text-fg-2 [overflow-wrap:anywhere]", !onClick && "select-text")}>
        {children}
      </span>
      {right !== undefined && <span className="num shrink-0 text-sm font-medium">{right}</span>}
      {onClick ? <Pencil size={15} className="shrink-0 self-center text-fg-3" aria-hidden /> : <span className="w-[15px] shrink-0" />}
    </>
  );
  const cls = "flex w-full items-baseline gap-3 px-gutter py-2.5 text-left";
  return onClick ? (
    <button type="button" onClick={onClick} className={cx("pressable", cls)} {...(label ? { "aria-label": label } : {})}>
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

const diskDetail = (d: ParsedDisk) => (d.volume === "none" ? "no media" : d.storage ? `${d.storage}:${d.volume}` : d.volume);
const diskNote = (d: ParsedDisk) => (d.kind === "unused" ? "Not attached. It still takes up space." : d.mountpoint && d.kind !== "rootfs" ? `mounted at ${d.mountpoint}` : undefined);
const diskKind = (d: ParsedDisk) => (d.bind ? "bind mount" : DISK_KIND[d.kind]);
const netPills = (n: ParsedNet) =>
  [
    n.vlan && `VLAN ${n.vlan}`,
    n.firewall !== undefined && (n.firewall ? "firewall on" : "firewall off"),
    n.linkDown && "link down",
    n.rate && `limit ${n.rate} MB/s`,
    n.mtu && `MTU ${n.mtu}`,
    ...n.extra,
  ].filter((x): x is string => !!x);
const netAddresses = (n: ParsedNet) => [n.ip && `IPv4 ${n.ip}${n.gw ? ` via ${n.gw}` : ""}`, n.ip6 && `IPv6 ${n.ip6}${n.gw6 ? ` via ${n.gw6}` : ""}`].filter(Boolean).join(" · ");

function DiskRow({ d, onClick }: { d: ParsedDisk; onClick?: (() => void) | undefined }) {
  return (
    <DeviceRow
      icon={d.kind === "cdrom" || d.kind === "cloudinit" ? <Disc size={16} aria-hidden /> : <HardDrive size={16} aria-hidden />}
      name={d.key}
      kind={diskKind(d)}
      right={d.size}
      detail={diskDetail(d)}
      note={diskNote(d)}
      pills={d.flags}
      {...(onClick ? { onClick } : {})}
    />
  );
}

function NetRow({ n, onClick }: { n: ParsedNet; onClick: () => void }) {
  return (
    <DeviceRow
      icon={<Network size={16} aria-hidden />}
      name={n.key}
      kind={<Meta items={[n.name, n.model]} />}
      right={n.bridge}
      detail={n.mac}
      note={netAddresses(n) || undefined}
      pills={netPills(n)}
      onClick={onClick}
    />
  );
}

export function ConfigTab({ g, gref, block }: GuestTabProps) {
  const configQ = useGuestConfig(gref);
  const pendingQ = useGuestPending(gref);
  const tagStyle = useTagStyle();
  const cfg = configQ.data;
  const view = useMemo(() => (cfg ? buildConfigView(g.type, cfg) : undefined), [cfg, g.type]);
  const pending = useMemo(() => pendingChanges(pendingQ.data), [pendingQ.data]);
  const [sheet, setSheet] = useState<"notes" | "tags" | "resources" | "resize" | undefined>();
  const [rawOpen, setRawOpen] = useState(false);
  /** undefined until first opened (the sheet is loaded then). */
  const [startup, setStartup] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [disk, setDisk] = useState<{ key: string; open: boolean }>();
  /** `key` undefined adds an interface. */
  const [net, setNet] = useState<{ key: string | undefined; open: boolean }>();
  const desk = useDesk();
  const kind = GUEST_KIND[g.type];
  const name = guestName(g);
  const idLabel = `${kind.short} ${g.vmid}`;

  if (!cfg || !view) {
    return configQ.isError ? (
      <ErrorState error={configQ.error} onRetry={() => void configQ.refetch()} retrying={configQ.isFetching} />
    ) : desk ? (
      <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-x-6">
        {[0, 1].map((i) => (
          <Card key={i} pad="none">
            <SkeletonRows count={5} />
          </Card>
        ))}
      </div>
    ) : (
      <Card pad="none">
        <SkeletonRows count={6} />
      </Card>
    );
  }

  const canResize = resizableDisks(g.type, cfg).length > 0;
  const onboot = Number(cfg.onboot ?? 0) === 1;
  const tags = parseTags(typeof cfg.tags === "string" ? cfg.tags : undefined);
  const notes = typeof cfg.description === "string" ? cfg.description.replace(/\s+$/, "") : "";
  const toggleBoot = async (next: boolean) => {
    setSaving(true);
    await putConfig(gref, `${name}: start at boot ${next ? "on" : "off"}`, "onboot", next ? 1 : 0);
    await configQ.refetch();
    setSaving(false);
  };

  const quick = (
    <>
      <Section title="Quick settings">
        {block && <Notice tone="blocked" className="mb-2.5">{block}</Notice>}
        <Card pad="none">
          <Switch
            className="px-gutter"
            label="Start at boot"
            checked={onboot}
            disabled={!!block || saving}
            onChange={(v) => void toggleBoot(v)}
          />
          <ListRow
            title="Startup order"
            subtitle={`${cfg.startup ? describeStartup(cfg.startup) : "Not set"}${onboot ? "" : " · used only when start at boot is on"}`}
            trailing={<Pencil size={16} className="text-fg-3" aria-hidden />}
            onClick={() => setStartup(true)}
          />
          <ListRow
            title="Tags"
            subtitle={
              tags.length ? (
                <TagList tags={tags} tagStyle={tagStyle} className="whitespace-normal py-0.5" />
              ) : (
                "None"
              )
            }
            trailing={<Pencil size={16} className="text-fg-3" aria-hidden />}
            onClick={() => setSheet("tags")}
          />
          <ListRow
            title="Notes"
            subtitle={notes ? notes.split("\n").find((l) => l.trim()) : "None"}
            trailing={<Pencil size={16} className="text-fg-3" aria-hidden />}
            onClick={() => setSheet("notes")}
          />
        </Card>
      </Section>
    </>
  );
  const sizing = (
    <>
      {view.groups
        .filter((gr) => gr.title === "CPU" || gr.title === "Memory")
        .map((gr) => (
          <Section
            key={gr.title}
            title={gr.title}
            action={<SectionButton onClick={() => setSheet("resources")}>Edit</SectionButton>}
          >
            <Card pad="none">
              <KeyValue items={gr.rows} />
            </Card>
          </Section>
        ))}
    </>
  );
  const disks = (
    <>
      {view.disks.length > 0 && (
        <Section
          title={g.type === "lxc" ? "Storage" : "Disks"}
          action={canResize ? <SectionButton onClick={() => setSheet("resize")}>Grow disk</SectionButton> : undefined}
        >
          <Card pad="none">
            {view.disks.map((d) => {
              const actionable = movableVolume(g.type, d.key, cfg[d.key]) ?? unusedVolume(d.key, cfg[d.key]);
              return <DiskRow key={d.key} d={d} onClick={actionable ? () => setDisk({ key: d.key, open: true }) : undefined} />;
            })}
          </Card>
        </Section>
      )}
    </>
  );
  const network = (
    <>
      <Section title="Network" action={<SectionButton onClick={() => setNet({ key: undefined, open: true })}>Add</SectionButton>}>
        <Card pad="none">
          {view.nets.length === 0 ? (
            <p className="px-gutter py-4 text-sm text-fg-2">No network device.</p>
          ) : (
            view.nets.map((n) => <NetRow key={n.key} n={n} onClick={() => setNet({ key: n.key, open: true })} />)
          )}
        </Card>
      </Section>
    </>
  );
  const otherGroups = (
    <>
      {view.groups
        .filter((gr) => gr.title !== "CPU" && gr.title !== "Memory")
        .map((gr) => (
          <Section key={gr.title} title={gr.title}>
            <Card pad="none">
              <KeyValue items={gr.rows} />
            </Card>
          </Section>
        ))}
    </>
  );
  const rawConfig = (
    <>
      {view.raw.length > 0 && (
        <Section>
          <Card pad="none">
            <div>
              <button
                type="button"
                aria-expanded={rawOpen}
                aria-controls="raw-config-list"
                onClick={() => setRawOpen(!rawOpen)}
                className="pressable flex min-h-13 w-full items-center gap-3 px-gutter text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-15 font-medium">Raw config</span>
                  <span className="num block text-13 text-fg-2">
                    {view.raw.length} other {view.raw.length === 1 ? "setting" : "settings"}
                  </span>
                </span>
                <ChevronDown size={18} className={cx("shrink-0 text-fg-3 transition-transform duration-200", rawOpen && "rotate-180")} aria-hidden />
              </button>
              <div
                id="raw-config-list"
                className={cx(
                  "grid transition-[grid-template-rows] duration-200 ease-out",
                  rawOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
                )}
                aria-hidden={!rawOpen}
              >
                <div className="min-h-0 overflow-hidden">
                  <dl className="divide-y divide-line border-t border-line">
                    {view.raw.map((r, i) => (
                      <div key={`${r.label}-${i}`} className="px-gutter py-2.5">
                        <dt className="font-mono text-xs text-fg-2">{r.label}</dt>
                        <dd tabIndex={rawOpen ? -1 : undefined} className="num mt-0.5 select-text break-all font-mono text-13 leading-snug">{r.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              </div>
            </div>
          </Card>
        </Section>
      )}
    </>
  );

  // The desktop's hardware column: the same facts, a line each.
  const sizingRows = view.groups.filter((gr) => gr.title === "CPU" || gr.title === "Memory");
  const hardware = (
    <>
      {sizingRows.length > 0 && (
        <Section title="CPU and memory">
          <Card pad="none">
            {sizingRows.map((gr) => (
              <CompactRow key={gr.title} name={gr.title} onClick={() => setSheet("resources")} label={`Edit ${gr.title === "CPU" ? "CPU" : "memory"}`}>
                <Meta items={gr.rows.map((r) => (r.label === gr.title ? r.value : `${r.label} ${r.value}`))} />
              </CompactRow>
            ))}
          </Card>
        </Section>
      )}
      {view.disks.length > 0 && (
        <Section
          title={g.type === "lxc" ? "Storage" : "Disks"}
          action={canResize ? <SectionButton onClick={() => setSheet("resize")}>Grow disk</SectionButton> : undefined}
        >
          <Card pad="none">
            {view.disks.map((d) => {
              const actionable = movableVolume(g.type, d.key, cfg[d.key]) ?? unusedVolume(d.key, cfg[d.key]);
              return (
                <CompactRow key={d.key} name={d.key} mono right={d.size} onClick={actionable ? () => setDisk({ key: d.key, open: true }) : undefined} label={`Move or remove ${d.key}`}>
                  <span className="font-mono">{diskDetail(d)}</span>
                  <Gap />
                  <Meta items={[diskKind(d), diskNote(d), ...d.flags]} />
                </CompactRow>
              );
            })}
          </Card>
        </Section>
      )}
      <Section title="Network" action={<SectionButton onClick={() => setNet({ key: undefined, open: true })}>Add</SectionButton>}>
        <Card pad="none">
          {view.nets.length === 0 ? (
            <p className="px-gutter py-4 text-sm text-fg-2">No network device.</p>
          ) : (
            view.nets.map((n) => (
              <CompactRow key={n.key} name={n.key} mono right={n.bridge} onClick={() => setNet({ key: n.key, open: true })} label={`Edit ${n.key}`}>
                <Meta items={[n.name, n.model, n.mac, netAddresses(n), ...netPills(n)]} />
              </CompactRow>
            ))
          )}
        </Card>
      </Section>
    </>
  );

  return (
    <>
      <PendingCard g={g} gref={gref} pending={pending} block={block} />

      {desk ? (
        <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-x-6">
          <div>{hardware}</div>
          <div>
            {quick}
            {otherGroups}
            {rawConfig}
          </div>
        </div>
      ) : (
        <div>
          <div>
            {quick}
            {sizing}
          </div>
          <div>
            {disks}
            {network}
            {otherGroups}
            {rawConfig}
          </div>
        </div>
      )}
      <p className="px-1 text-xs leading-relaxed text-fg-3">
        CPU, memory, disks (size and storage) and network can be changed here. Other hardware changes are made in the Proxmox desktop UI.
      </p>

      {startup !== undefined && (
        <Suspense fallback={null}>
          <StartupSheet open={startup} onClose={() => setStartup(false)} gref={gref} cfg={cfg} name={name} subtitle={<Meta items={[name, idLabel]} />} block={block} />
        </Suspense>
      )}
      {disk && (
        <Suspense fallback={null}>
          <DiskSheet
            key={disk.key}
            open={disk.open}
            onClose={() => setDisk((x) => x && { ...x, open: false })}
            g={g}
            gref={gref}
            cfg={cfg}
            diskKey={disk.key}
            name={name}
            idLabel={idLabel}
            block={block}
          />
        </Suspense>
      )}
      {net && (
        <Suspense fallback={null}>
          <NetworkSheet
            open={net.open}
            onClose={() => setNet((n) => n && { ...n, open: false })}
            g={g}
            gref={gref}
            cfg={cfg}
            netKey={net.key}
            pendingKeys={pending.map((p) => p.key)}
            name={name}
            subtitle={<Meta items={[name, idLabel]} />}
            block={block}
          />
        </Suspense>
      )}
      <EditNotesSheet open={sheet === "notes"} onClose={() => setSheet(undefined)} gref={gref} name={name} idLabel={idLabel} block={block} value={notes} />
      <EditResourcesSheet
        open={sheet === "resources"}
        onClose={() => setSheet(undefined)}
        g={g}
        gref={gref}
        cfg={cfg}
        subtitle={<Meta items={[name, idLabel]} />}
        name={name}
        block={block}
      />
      <ResizeDiskSheet
        open={sheet === "resize"}
        onClose={() => setSheet(undefined)}
        g={g}
        gref={gref}
        cfg={cfg}
        subtitle={<Meta items={[name, idLabel]} />}
        name={name}
        block={block}
      />
      <EditTagsSheet open={sheet === "tags"} onClose={() => setSheet(undefined)} gref={gref} name={name} idLabel={idLabel} block={block} value={tags} />
    </>
  );
}
