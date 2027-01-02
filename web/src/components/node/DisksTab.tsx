import { ChevronRight, HardDrive, LoaderCircle, RotateCw, TriangleAlert, Usb } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { DASH, formatBytes, formatBytesPair, formatPercent, ratio } from "../../lib/format.ts";
import { useLast } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import {
  diskKind,
  flattenLvm,
  healthTone,
  parseSmartText,
  smartSummary,
  useDisks,
  useLvm,
  useLvmThin,
  useSmart,
  useSmartWarnings,
  useZfs,
} from "../../lib/node-queries.ts";
import type { Disk, Smart, SmartAttribute } from "../../lib/node-queries.ts";
import { toNum } from "../../lib/storage-queries.ts";
import {
  After,
  BottomSheet,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  Freshness,
  Gap,
  IconButton,
  KeyValue,
  Meta,
  MeterRow,
  Section,
  Skeleton,
  SkeletonRows,
  StatusBadge,
  usageLevel,
} from "../ui/index.ts";
import { useSettled } from "./layout-memory.ts";

const healthWord = (h: string | undefined) => (h ? h.toLowerCase() : "unknown");

/** `wearout` from the disk list is the life LEFT in percent (100 = new). */
function lifeLeft(d: Pick<Disk, "wearout">): number | undefined {
  const w = toNum(d.wearout);
  return w !== undefined && w >= 0 && w <= 100 ? w : undefined;
}

function DiskRow({ d, warnings, onOpen }: { d: Disk; warnings: string[] | undefined; onOpen: (devpath: string) => void }) {
  const life = lifeLeft(d);
  const usb = d.type === "usb";
  // The overall SMART verdict can say PASSED while the attributes already show trouble
  // (reallocated or pending sectors): the list must not look healthy then.
  const tone = healthTone(d.health);
  const warn = !!warnings?.length && tone !== "err";
  return (
    <button type="button" onClick={() => onOpen(d.devpath)} className="pressable flex w-full items-start gap-3 px-gutter py-3 text-left">
      <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2 text-fg-2">
        {usb ? <Usb size={18} aria-hidden /> : <HardDrive size={18} aria-hidden />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-15 font-medium leading-snug">{d.model?.replace(/_/g, " ") || d.devpath}</span>
          <StatusBadge className="shrink-0" tone={warn ? "warn" : tone} label={warn ? "warning" : healthWord(d.health)} />
        </span>
        {/* The badge says it is a warning; this line says why, in plain text. */}
        {!!warnings?.length && (
          <span className="num mt-0.5 block truncate text-13 leading-snug">
            {warnings[0]}
            {warnings.length > 1 ? ` and ${warnings.length - 1} more` : ""}
          </span>
        )}
        <span className="num mt-0.5 block truncate text-13 leading-snug text-fg-2">
          <span className="font-mono">{d.devpath}</span><Gap />{formatBytes(d.size)}<Gap />{diskKind(d)}
        </span>
        <span className="num mt-0.5 block truncate text-xs leading-snug text-fg-3">
          <Meta items={[d.used ? `used for ${d.used}` : "unused", !!d.mounted && "mounted", !!d.gpt && "GPT", life !== undefined && `${life}% life left`]} />
        </span>
      </span>
      <ChevronRight size={18} className="-mr-1 shrink-0 self-center text-fg-3" aria-hidden />
    </button>
  );
}

/** The disks as a table, at `desk:`. */
function DiskTable({ rows, warnings, onOpen }: { rows: Disk[] | undefined; warnings: Map<string, string[]>; onOpen: (devpath: string) => void }) {
  const none = <span className="text-fg-3">-</span>;
  return (
    <DataTable
      label="Physical disks"
      rows={rows}
      rowKey={(d) => d.devpath}
      onOpen={(d) => onOpen(d.devpath)}
      skeleton={3}
      columns={[
        {
          key: "model",
          label: "Model",
          sort: (d) => d.model || d.devpath,
          render: (d) => d.model?.replace(/_/g, " ") || d.devpath,
        },
        { key: "device", label: "Device", className: "w-32", sort: (d) => d.devpath, render: (d) => <span className="font-mono">{d.devpath}</span> },
        { key: "size", label: "Size", align: "right", className: "w-24", sort: (d) => toNum(d.size), render: (d) => formatBytes(d.size) },
        { key: "type", label: "Type", className: "hidden w-32 @4xl:table-cell", sort: diskKind, render: diskKind },
        {
          key: "life",
          label: "Life left",
          align: "right",
          className: "w-24",
          sort: lifeLeft,
          render: (d) => {
            const life = lifeLeft(d);
            return life === undefined ? none : `${life}%`;
          },
        },
        {
          key: "health",
          label: "Health",
          className: "w-60 @5xl:w-72",
          sort: (d) => (healthTone(d.health) === "err" ? 2 : warnings.get(d.devpath)?.length ? 1 : 0),
          render: (d) => {
            const list = warnings.get(d.devpath);
            const tone = healthTone(d.health);
            const warn = !!list?.length && tone !== "err";
            return (
              <span className="flex min-w-0 items-center gap-2">
                <StatusBadge className="shrink-0" tone={warn ? "warn" : tone} label={warn ? "warning" : healthWord(d.health)} />
                {!!list?.length && (
                  <span className="num min-w-0 truncate text-fg" title={list.join(", ")}>
                    {list[0]}
                    {list.length > 1 ? ` and ${list.length - 1} more` : ""}
                  </span>
                )}
              </span>
            );
          },
        },
        { key: "used", label: "Used for", className: "w-28", sort: (d) => d.used, render: (d) => d.used || "unused" },
      ]}
    />
  );
}

function Tile({ label, value, sub, bad }: { label: string; value: ReactNode; sub?: ReactNode; bad?: boolean }) {
  return (
    <div className="min-w-0 rounded-control border border-line bg-surface-2 p-3">
      <div className="truncate text-xs text-fg-2">{label}</div>
      <div className={cx("num mt-0.5 flex items-center gap-1.5 truncate text-19 font-semibold leading-7", bad && "text-warn")}>
        {bad && <TriangleAlert size={15} className="shrink-0" aria-label="warning" />}
        {value}
      </div>
      {sub && <div className="num truncate text-xs text-fg-3">{sub}</div>}
    </div>
  );
}

function hours(h: number | undefined): { value: string; sub?: string } {
  if (h === undefined) return { value: DASH };
  const days = h / 24;
  return { value: `${h.toLocaleString()} h`, sub: days >= 365 ? `${(days / 365).toFixed(1)} years` : `${Math.round(days)} days` };
}

function AttributeRow({ a }: { a: SmartAttribute }) {
  const fail = (a.fail ?? "").trim();
  const failed = fail !== "" && fail !== "-";
  const value = toNum(a.value);
  const thresh = toNum(a.threshold);
  // Normalised values count DOWN towards the threshold.
  const near = value !== undefined && thresh !== undefined && thresh > 0 && value <= thresh;
  return (
    <div className="px-gutter py-2.5">
      <div className="flex items-baseline gap-2">
        <span className="num w-7 shrink-0 font-mono text-xs text-fg-3">{String(a.id ?? "").trim()}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{(a.name ?? "").replace(/_/g, " ")}</span>
        {(failed || near) && (
          <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-warn">
            <TriangleAlert size={12} aria-hidden />
            {failed ? (/now/i.test(fail) ? "failing" : "failed before") : "at threshold"}
          </span>
        )}
      </div>
      <div className="num mt-1 flex gap-3 pl-9 text-xs text-fg-2">
        <span>
          value <span className="font-medium text-fg">{a.value ?? DASH}</span>
        </span>
        <span>worst {a.worst ?? DASH}</span>
        <span>threshold {a.threshold ?? DASH}</span>
      </div>
      <div className="mt-0.5 pl-9 font-mono text-xs [overflow-wrap:anywhere] text-fg-2">raw {String(a.raw ?? DASH)}</div>
    </div>
  );
}

function SmartBody({ disk, smart }: { disk: Disk; smart: Smart }) {
  const sum = useMemo(() => smartSummary(smart), [smart]);
  const rows = useMemo(() => parseSmartText(smart.text), [smart.text]);
  const life = lifeLeft(disk) ?? toNum(smart.wearout);
  const on = hours(sum.powerOnHours);
  const hasNumbers =
    sum.temperature !== undefined || sum.powerOnHours !== undefined || sum.reallocated !== undefined || sum.percentUsed !== undefined;
  const noData = !smart.attributes?.length && rows.length === 0;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-gutter pb-3">
        <StatusBadge tone={healthTone(smart.health)} label={`SMART ${healthWord(smart.health)}`} />
      </div>
      {sum.warnings.length > 0 && (
        <div className="mx-gutter mb-3 rounded-control bg-warn-soft p-3 text-warn">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert size={16} aria-hidden />
            Worth watching{healthTone(smart.health) === "ok" ? ", although the overall check passed" : ""}
          </div>
          <ul className="num mt-1.5 list-disc space-y-0.5 pl-9 text-13 leading-snug">
            {sum.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {hasNumbers && (
        <div className="grid grid-cols-2 gap-2.5 px-gutter pb-3">
          {sum.temperature !== undefined && <Tile label="Temperature" value={`${sum.temperature}°C`} bad={sum.temperature >= 60} />}
          {sum.powerOnHours !== undefined && <Tile label="Powered on" value={on.value} sub={on.sub} />}
          {sum.percentUsed !== undefined && <Tile label="Endurance used" value={`${sum.percentUsed}%`} sub={sum.written ? `${sum.written} written` : undefined} bad={sum.percentUsed >= 90} />}
          {sum.availableSpare !== undefined && (
            <Tile
              label="Available spare"
              value={`${sum.availableSpare}%`}
              sub={sum.spareThreshold !== undefined ? `threshold ${sum.spareThreshold}%` : undefined}
              bad={sum.spareThreshold !== undefined && sum.availableSpare <= sum.spareThreshold}
            />
          )}
          {sum.reallocated !== undefined && <Tile label="Reallocated sectors" value={sum.reallocated.toLocaleString()} bad={sum.reallocated > 0} />}
          {sum.pending !== undefined && <Tile label="Pending sectors" value={sum.pending.toLocaleString()} bad={sum.pending > 0} />}
          {sum.uncorrectable !== undefined && sum.uncorrectable > 0 && <Tile label="Uncorrectable" value={sum.uncorrectable.toLocaleString()} bad />}
          {sum.mediaErrors !== undefined && <Tile label="Media errors" value={sum.mediaErrors.toLocaleString()} bad={sum.mediaErrors > 0} />}
          {sum.powerCycles !== undefined && <Tile label="Power cycles" value={sum.powerCycles.toLocaleString()} sub={sum.unsafeShutdowns !== undefined ? `${sum.unsafeShutdowns.toLocaleString()} unsafe` : undefined} />}
          {life !== undefined && sum.percentUsed === undefined && <Tile label="Life left" value={`${life}%`} bad={life <= 10} />}
        </div>
      )}
      <KeyValue
        className="border-y border-line"
        items={[
          { label: "Device", value: disk.devpath, mono: true },
          { label: "Model", value: disk.model?.replace(/_/g, " "), wrap: true },
          { label: "Serial", value: disk.serial, mono: true, wrap: true },
          { label: "Size", value: formatBytes(disk.size) },
          { label: "Type", value: diskKind(disk) },
          { label: "Used for", value: disk.used },
          !!disk.wwn && disk.wwn !== "unknown" && { label: "WWN", value: disk.wwn, mono: true, wrap: true },
        ]}
      />
      {noData && (
        <p className="px-gutter py-4 text-13 leading-relaxed text-fg-2">
          This device does not report SMART data{disk.type === "usb" ? " (USB bridges usually do not pass it through)" : ""}.
        </p>
      )}
      {!!smart.attributes?.length && (
        <>
          <h3 className="px-gutter pt-4 pb-1 text-14 font-semibold text-fg">Attributes</h3>
          <div className="divide-y divide-line">
            {smart.attributes.map((a, i) => (
              <AttributeRow key={`${a.id ?? i}-${a.name ?? ""}`} a={a} />
            ))}
          </div>
        </>
      )}
      {rows.length > 0 && (
        <>
          <h3 className="px-gutter pt-4 pb-1 text-14 font-semibold text-fg">Health log</h3>
          <dl className="divide-y divide-line">
            {rows.map((r, i) => (
              <div key={`${r.label}-${i}`} className="flex items-baseline justify-between gap-4 px-gutter py-2">
                <dt className="min-w-0 text-13 text-fg-2">{r.label}</dt>
                <dd className="num shrink-0 text-right font-mono text-13">{r.value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </>
  );
}

function SmartSheet({ node, disk, onClose }: { node: string; disk: Disk | undefined; onClose: () => void }) {
  const d = useLast(disk);
  // The last disk's key while the sheet closes, or its content turns into the skeleton.
  const smart = useSmart(node, d?.devpath);
  if (!d) return null;
  // keepPreviousData would show the previous disk's values under this disk's name.
  const data = smart.isPlaceholderData ? undefined : smart.data;
  return (
    <BottomSheet
      pad="none"
      desktopMode="drawer"
      open={!!disk}
      onClose={onClose}
      title={d.model?.replace(/_/g, " ") || d.devpath}
      subtitle={
        <span className="num">
          <span className="font-mono">{d.devpath}</span><Gap />{formatBytes(d.size)}<Gap />{diskKind(d)}
        </span>
      }
    >
      {data ? (
        <SmartBody disk={d} smart={data} />
      ) : smart.isError ? (
        <ErrorState error={smart.error} onRetry={() => void smart.refetch()} retrying={smart.isFetching} title="Could not read SMART data" />
      ) : (
        <div className="space-y-3 px-gutter pb-4" role="status" aria-label="Reading SMART data">
          <p className="flex items-center gap-2 text-13 text-fg-2">
            <LoaderCircle size={15} className="animate-spin text-accent" aria-hidden />
            Reading SMART data… a sleeping disk has to spin up first.
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-[76px] rounded-control" />
            ))}
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

/** A thin pool's metadata. Full metadata breaks the pool while its data meter still looks fine. */
function Metadata({ used, size }: { used: number | undefined; size: number }) {
  const full = ratio(used, size);
  const level = usageLevel(full);
  return (
    <div className="num flex justify-between text-xs text-fg-2">
      <span className={cx("flex items-center gap-1", level === "crit" ? "text-err" : level === "warn" ? "text-warn" : undefined)}>
        {level !== "normal" && <TriangleAlert size={12} aria-label={level === "crit" ? "critical" : "warning"} />}
        Metadata {formatPercent(full)} used
      </span>
      <span>{formatBytesPair(used, size)}</span>
    </div>
  );
}

function Pools({ node }: { node: string }) {
  const zfsQ = useZfs(node);
  const thinQ = useLvmThin(node);
  const lvmQ = useLvm(node);
  // All at once: one by one they would push each other down.
  if (zfsQ.isPending || thinQ.isPending || lvmQ.isPending) return null;
  const zfs = zfsQ.data ?? [];
  const thin = thinQ.data ?? [];
  const vgs = flattenLvm(lvmQ.data);
  return (
    <div className="desk:grid desk:grid-cols-2 desk:items-start desk:gap-x-6">
      {zfs.length > 0 && (
        <Section title="ZFS pools">
          <Card pad="none">
            {zfs.map((p) => (
              <div key={p.name} className="px-gutter py-3">
                {/* A pool that is not whole must not look like the others. */}
                {healthTone(p.health) !== "ok" && <StatusBadge className="mb-1.5" tone={healthTone(p.health)} label={healthWord(p.health)} />}
                <MeterRow
                  label={p.name}
                  hint={healthTone(p.health) === "ok" ? healthWord(p.health) : undefined}
                  value={ratio(p.alloc, p.size)}
                  detail={formatBytesPair(p.alloc, p.size)}
                  detailRight={<Meta items={[`${formatBytes(p.free)} free`, p.frag !== undefined && `${p.frag}% fragmented`]} />}
                />
              </div>
            ))}
          </Card>
        </Section>
      )}
      {thin.length > 0 && (
        <Section title="LVM thin pools">
          <Card pad="none">
            {thin.map((p) => (
              <div key={`${p.vg}/${p.lv}`} className="space-y-3 px-gutter py-3">
                <MeterRow
                  label={`${p.vg ?? "?"}/${p.lv}`}
                  hint="data"
                  value={ratio(p.used, p.lv_size)}
                  detail={formatBytesPair(p.used, p.lv_size)}
                  detailRight={p.lv_size !== undefined && p.used !== undefined ? `${formatBytes(Math.max(0, p.lv_size - p.used))} free` : undefined}
                />
                {p.metadata_size !== undefined && <Metadata used={p.metadata_used} size={p.metadata_size} />}
              </div>
            ))}
          </Card>
        </Section>
      )}
      {vgs.length > 0 && (
        <Section title="LVM volume groups">
          <Card pad="none">
            {vgs.map((vg) => {
              const used = vg.size !== undefined && vg.free !== undefined ? vg.size - vg.free : undefined;
              return (
                <div key={vg.name} className="px-gutter py-3">
                  <MeterRow
                    label={vg.name}
                    hint={vg.lvcount !== undefined ? `${vg.lvcount} LVs` : undefined}
                    value={ratio(used, vg.size)}
                    neutral
                    detail={`${formatBytesPair(used, vg.size)} allocated`}
                    detailRight={`${formatBytes(vg.free)} unallocated`}
                  />
                  {vg.pvs.length > 0 && (
                    <div tabIndex={-1} className="mt-2 select-text truncate font-mono text-xs text-fg-3">on {vg.pvs.map((pv) => pv.name).join(", ")}</div>
                  )}
                </div>
              );
            })}
          </Card>
        </Section>
      )}
    </div>
  );
}

export function DisksTab({ node }: { node: string }) {
  const disks = useDisks(node);
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | undefined>();
  const desk = useDesk();
  const list = disks.data;
  const devpaths = useMemo(() => (list ?? []).map((d) => d.devpath), [list]);
  const { warnings, settled } = useSmartWarnings(node, devpaths);
  // A SMART warning is one more line in its disk's row. A sleeping disk takes seconds to answer:
  // the pools do not wait for that.
  const rowsSettled = useSettled(!!list && settled, 600);
  // SMART is read once (no polling); the button re-reads the list and every disk's SMART.
  const refresh = () => {
    void disks.refetch();
    void qc.invalidateQueries({ queryKey: ["pve", "nodes", node, "disks", "smart"] });
  };
  return (
    <>
      <Section
        title="Physical disks"
        action={
          <span className="-my-2 flex items-center gap-1 text-xs">
            <Freshness updatedAt={disks.dataUpdatedAt} stale={disks.isError} />
            <IconButton
              label="Refresh disks"
              icon={disks.isFetching ? <LoaderCircle size={18} className="animate-spin" aria-hidden /> : <RotateCw size={18} aria-hidden />}
              disabled={disks.isFetching}
              onClick={refresh}
            />
          </span>
        }
      >
        {!list ? (
          disks.isError ? (
            <ErrorState error={disks.error} onRetry={() => void disks.refetch()} retrying={disks.isFetching} />
          ) : desk ? (
            <DiskTable rows={undefined} warnings={warnings} onOpen={setOpen} />
          ) : (
            <Card pad="none">
              <SkeletonRows count={3} />
            </Card>
          )
        ) : list.length === 0 ? (
          <EmptyState icon={<HardDrive size={22} aria-hidden />} title="No disks reported" />
        ) : desk ? (
          <DiskTable rows={list} warnings={warnings} onOpen={setOpen} />
        ) : (
          <Card pad="none">
            {list.map((d) => (
              <DiskRow key={d.devpath} d={d} warnings={warnings.get(d.devpath)} onOpen={setOpen} />
            ))}
          </Card>
        )}
      </Section>
      <After ready={(!!list && rowsSettled) || disks.isError}>
        <Pools node={node} />
      </After>
      <SmartSheet node={node} disk={list?.find((d) => d.devpath === open)} onClose={() => setOpen(undefined)} />
    </>
  );
}
