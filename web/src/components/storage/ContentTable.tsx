/** The content of one storage as a table, for `desk:` screens. */
import { ArchiveRestore, ExternalLink, Lock, LockOpen, MoreHorizontal, ShieldCheck, Trash2 } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath } from "../../lib/guests.ts";
import { isOciTemplate } from "../../lib/oci.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { contentLabel, deleteBlock, isDeletable, isProtected, parseVolid, toNum, volumePathBlock, volumeVmid } from "../../lib/storage-queries.ts";
import type { GuestLabel, StorageVolume, VolumeGroup } from "../../lib/storage-queries.ts";
import { backupGuestType } from "../guest/restore.ts";
import { FastLink } from "../ui/FastLink.tsx";
import { DataTable, IconButton, StatusDot } from "../ui/index.ts";
import type { Column } from "../ui/index.ts";
import { toggleProtection, type VolumeMode } from "./VolumeSheet.tsx";

function heading(g: VolumeGroup): string {
  const title = g.vmid === undefined ? contentLabel(g.content, true) : g.guest ? guestName(g.guest) : `Guest ${g.vmid}`;
  const noun = g.items.every((v) => v.content === "backup") ? "backup" : "volume";
  const id = g.vmid === undefined ? undefined : g.guest ? `${GUEST_KIND[g.guest.type].short} ${g.vmid}` : "no such guest";
  return [title, id, `${g.items.length} ${g.items.length === 1 ? noun : `${noun}s`}`, formatBytes(g.size)].filter(Boolean).join(" · ");
}

/** The width of the table's box. Columns are left out by this, not hidden by CSS: the group
 *  heading rows span every column, so a hidden one would still take its share of the width. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export function ContentTable({ node, storage, groups, grouped, guests, onOpen, className }: {
  node: string;
  storage: string;
  /** In the order to list them; `undefined` while they load. */
  groups: VolumeGroup[] | undefined;
  grouped: boolean;
  guests: readonly GuestLabel[] | undefined;
  onOpen: (volid: string, mode: VolumeMode) => void;
  className?: string | undefined;
}) {
  const me = useSession();
  const navigate = useNavigate();
  const [box, width] = useWidth();
  const rows = useMemo(() => groups?.flatMap((g) => g.items), [groups]);
  const headings = useMemo(() => new Map(groups?.flatMap((g) => g.items.map((v) => [v.volid, heading(g)] as const))), [groups]);
  const byVmid = useMemo(() => new Map((guests ?? []).map((g) => [g.vmid, g])), [guests]);
  const guestOf = (v: StorageVolume) => {
    const id = volumeVmid(v);
    return id === undefined ? undefined : byVmid.get(id);
  };
  // A backup is identified by its time: where there is nothing else, that is the first column.
  const onlyBackups = !!rows?.length && rows.every((v) => v.content === "backup");
  const title = (v: StorageVolume) => (onlyBackups ? formatDateTime(toNum(v.ctime)) : parseVolid(v.volid).name);

  const date: Column<StorageVolume> = {
    key: "date",
    label: "Date",
    className: "w-40",
    sort: (v) => toNum(v.ctime),
    render: (v) => <span className="num">{formatDateTime(toNum(v.ctime))}</span>,
  };
  const guest: Column<StorageVolume> = {
    key: "guest",
    label: "Guest",
    className: "w-36",
    sort: (v) => {
      const g = guestOf(v);
      return g ? guestName(g) : volumeVmid(v);
    },
    render: (v) => {
      const g = guestOf(v);
      const id = volumeVmid(v);
      if (g) {
        return (
          // Above the row's button.
          <FastLink to={guestPath(g)} className="relative z-10 hover:text-fg hover:underline">
            {guestName(g)}
          </FastLink>
        );
      }
      return id === undefined ? "–" : <span className="num text-warn">{id}, no such guest</span>;
    },
  };
  const format: Column<StorageVolume> = {
    key: "format",
    label: "Format",
    className: "w-24",
    sort: (v) => v.format,
    render: (v) => (isOciTemplate(v) ? "OCI image" : (v.format ?? "–")),
  };
  const size: Column<StorageVolume> = { key: "size", label: "Size", className: "w-24", align: "right", sort: (v) => toNum(v.size), render: (v) => formatBytes(toNum(v.size)) };
  const notes: Column<StorageVolume> = {
    key: "notes",
    label: "Notes",
    sort: (v) => v.notes,
    // A note that only repeats the guest's name says nothing.
    render: (v) => {
      const g = guestOf(v);
      return v.notes && (!g || v.notes !== guestName(g)) ? <span title={v.notes}>{v.notes}</span> : "";
    },
  };
  const flags = (v: StorageVolume) => (
    <>
      {isProtected(v) && <ShieldCheck size={15} className="shrink-0 text-accent" aria-label="protected" />}
      {v.verification?.state && v.verification.state !== "ok" && <StatusDot tone="err" status={`verification ${v.verification.state}`} size={11} />}
    </>
  );
  // A column that would be empty on every row is left out, and so is one there is no room for.
  const dated = !!rows?.some((v) => toNum(v.ctime));
  const noted = !rows || rows.some((v) => v.notes);
  const flagged = !!rows?.some((v) => isProtected(v) || (v.verification?.state && v.verification.state !== "ok"));
  const protection: Column<StorageVolume> = {
    key: "protected",
    label: "Protected",
    className: "w-28",
    sort: (v) => (isProtected(v) ? "a" : "b"),
    render: (v) => <span className="flex items-center gap-2">{flags(v)}</span>,
  };
  const first: Column<StorageVolume> = {
    key: onlyBackups ? "date" : "name",
    label: onlyBackups ? "Date" : "Name",
    ...(onlyBackups ? { className: "w-40" } : {}),
    sort: onlyBackups ? date.sort! : (v) => parseVolid(v.volid).name,
    render: (v) => (
      <span className="flex items-center gap-2">
        <span className="num truncate" title={parseVolid(v.volid).name}>{title(v)}</span>
        {!(flagged && width >= 1024) && flags(v)}
      </span>
    ),
  };

  const actions = (v: StorageVolume) => {
    const name = title(v);
    const g = guestOf(v);
    const serverBlock = mutationBlock(me, volumeVmid(v)) ?? volumePathBlock(v.volid);
    const locked = isProtected(v);
    const restoreBlock = mutationBlock(me);
    const delBlock = serverBlock ?? deleteBlock(v);
    const button = (label: string, icon: ReactNode, onClick: () => void, block?: string) => (
      <IconButton label={`${label} ${name}`} title={block ?? label} icon={icon} className="size-8" disabled={!!block} onClick={onClick} />
    );
    return (
      <>
        {v.content === "backup" ? (
          <>
            {backupGuestType(v) && button("Restore", <ArchiveRestore size={16} aria-hidden />, () => onOpen(v.volid, "restore"), restoreBlock)}
            {button(locked ? "Remove protection from" : "Protect", locked ? <LockOpen size={16} aria-hidden /> : <Lock size={16} aria-hidden />, () => toggleProtection(node, storage, v), serverBlock)}
          </>
        ) : isDeletable(v) ? (
          button("Delete", <Trash2 size={16} aria-hidden />, () => onOpen(v.volid, "delete"), delBlock)
        ) : (
          g && button("Open the guest of", <ExternalLink size={16} aria-hidden />, () => void navigate(guestPath(g)))
        )}
        <IconButton label={`More for ${name}`} icon={<MoreHorizontal size={16} aria-hidden />} className="size-8" onClick={() => onOpen(v.volid, "menu")} />
      </>
    );
  };

  const columns = [
    first,
    ...(onlyBackups || width >= 1024 ? [guest] : []),
    ...(width >= 672 ? [format] : []),
    ...(!onlyBackups && (dated || !rows) ? [date] : []),
    size,
    // With a name column beside them, both need more room.
    ...(noted && width >= (onlyBackups ? 768 : 896) ? [notes] : []),
    ...(flagged && width >= 1024 ? [protection] : []),
  ];

  return (
    <div ref={box} className={className}>
      <DataTable
        label="Content"
        rows={rows}
        rowKey={(v) => v.volid}
        onOpen={(v) => onOpen(v.volid, "sheet")}
        onMenu={(v) => onOpen(v.volid, "menu")}
        {...(grouped ? { group: (v: StorageVolume) => headings.get(v.volid) ?? "" } : {})}
        columns={columns}
        actions={actions}
        actionsClass="w-30"
        skeleton={8}
      />
    </div>
  );
}
