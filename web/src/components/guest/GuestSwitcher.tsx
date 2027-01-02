import { Check, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { guestName, guestPath } from "../../lib/guests.ts";
import type { ClusterResource, GuestResource } from "../../lib/pve-types.ts";
import { isGuest } from "../../lib/pve-types.ts";
import { useResources } from "../../lib/queries.ts";
import { BottomSheet, SearchInput, SheetAction, StatusDot } from "../ui/index.ts";

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable=false])";
type Entry = Pick<GuestResource, "id" | "type" | "vmid" | "name" | "status" | "template">;
/** Only what the list shows: a poll that moves usage neither sorts nor draws it again. */
const entries = (d: ClusterResource[]): Entry[] => d.filter(isGuest).map(({ id, type, vmid, name, status, template }) => ({ id, type, vmid, name, status, template }));
const byName = (a: Entry, b: Entry) => guestName(a).localeCompare(guestName(b), undefined, { numeric: true }) || a.vmid - b.vmid;

/** Another guest of this host, from the `desk:` title: a searchable list, and "[" and "]" for
 *  the previous and next one by name. The open tab stays. */
export function GuestSwitcher({ g }: { g: GuestResource }) {
  const data = useResources(entries).data;
  const guests = useMemo(() => [...(data ?? [])].sort(byName), [data]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const { search } = useLocation();

  const go = (to: Entry) => {
    setOpen(false);
    if (to.id !== g.id) void navigate(`${guestPath(to)}${search}`, { replace: true });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "[" && e.key !== "]") || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(EDITABLE)) return;
      if (document.querySelector('[role="dialog"]')) return;
      const at = guests.findIndex((x) => x.id === g.id);
      const to = guests[(at + (e.key === "]" ? 1 : guests.length - 1)) % guests.length];
      if (at < 0 || !to) return;
      e.preventDefault();
      go(to);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  if (guests.length < 2) return null;

  const q = query.trim().toLowerCase();
  const shown = q ? guests.filter((x) => guestName(x).toLowerCase().includes(q) || String(x.vmid).includes(q)) : guests;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setQuery("");
          setOpen(true);
        }}
        aria-label="Switch guest"
        aria-haspopup="dialog"
        title="Switch guest ([ and ] for the previous and next)"
        className="pressable tap-area -my-1 inline-flex size-7 shrink-0 items-center justify-center rounded-control text-fg-2"
      >
        <ChevronDown size={18} strokeWidth={2.5} aria-hidden />
      </button>
      <BottomSheet pad="none" desktopMode="menu" open={open} onClose={() => setOpen(false)} title="Switch guest">
        {/* The sheet focuses what says data-autofocus: handed on to the field. */}
        <div
          className="px-2 pb-1 pt-1 outline-none"
          tabIndex={-1}
          data-autofocus
          onFocus={(e) => e.target === e.currentTarget && e.currentTarget.querySelector("input")?.focus({ preventScroll: true })}
          onKeyDown={(e) => e.key === "Enter" && shown[0] && e.target instanceof HTMLInputElement && go(shown[0])}
        >
          <SearchInput value={query} onChange={setQuery} placeholder="Name or ID" label="Search guests" />
        </div>
        <div className="max-h-[min(24rem,60vh)] overflow-y-auto [scrollbar-gutter:stable]">
          {shown.length === 0 && <p className="px-3 py-2 text-13 text-fg-2">No guest matches.</p>}
          {shown.map((x) => (
            <SheetAction
              key={x.id}
              icon={<StatusDot status={x.template ? "stopped" : (x.status ?? "unknown")} />}
              label={<span className="block truncate">{guestName(x)}</span>}
              trailing={
                <span className="num flex shrink-0 items-center gap-1 text-xs text-fg-3">
                  {x.id === g.id && <Check size={14} className="text-accent" aria-label="selected" />}
                  {x.vmid}
                </span>
              }
              onClick={() => go(x)}
            />
          ))}
        </div>
      </BottomSheet>
    </>
  );
}
