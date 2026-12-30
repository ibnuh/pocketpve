import { Box, ChevronLeft, Copy, Monitor } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { GUEST_KIND, guestName } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { BottomSheet, SheetAction } from "../ui/index.ts";
import { CloneSheet } from "./CloneSheet.tsx";
import { Notice } from "./shared.tsx";

/** The Guests page "+": New container, New VM, or Clone a template (picked from a list). */
export function NewGuestSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const me = useSession();
  const navigate = useNavigate();
  const guests = useGuests();
  const [view, setView] = useState<"menu" | "templates">("menu");
  const [clone, setClone] = useState<GuestResource>();
  useEffect(() => {
    if (open) setView("menu");
  }, [open]);

  const templates = useMemo(
    () => (guests.data ?? []).filter((g) => g.template).sort((a, b) => guestName(a).localeCompare(guestName(b), undefined, { numeric: true })),
    [guests.data],
  );
  const block = mutationBlock(me);
  const go = (to: string) => {
    onClose();
    void navigate(to);
  };

  return (
    <>
      <BottomSheet
        pad="none"
        desktopMode="menu"
        open={open}
        onClose={onClose}
        title={view === "menu" ? "New guest" : "Clone a template"}
        subtitle={view === "templates" ? `${templates.length} ${templates.length === 1 ? "template" : "templates"}` : undefined}
      >
        {block && (
          <div className="px-gutter pb-2">
            <Notice tone="blocked">{block}</Notice>
          </div>
        )}
        {view === "menu" ? (
          <>
            <SheetAction icon={<Box size={18} aria-hidden />} label="New container" description="From a container template" disabled={!!block} onClick={() => go("/guests/new/ct")} />
            <SheetAction icon={<Monitor size={18} aria-hidden />} label="New virtual machine" description="Empty, or with an ISO to install from" disabled={!!block} onClick={() => go("/guests/new/vm")} />
            <SheetAction
              icon={<Copy size={18} aria-hidden />}
              label="Clone a template"
              description={templates.length ? "Linked or full copy of a VM or CT template" : "No templates on this host"}
              disabled={!!block || templates.length === 0}
              onClick={() => setView("templates")}
            />
          </>
        ) : (
          <>
            <SheetAction icon={<ChevronLeft size={18} aria-hidden />} label="Back" onClick={() => setView("menu")} />
            <div className="mx-gutter my-1 border-t border-line desk:mx-3" />
            {templates.map((t) => (
              <SheetAction
                key={t.id}
                icon={t.type === "qemu" ? <Monitor size={18} aria-hidden /> : <Box size={18} aria-hidden />}
                label={guestName(t)}
                description={`${GUEST_KIND[t.type].short} template ${t.vmid} on ${t.node}`}
                onClick={() => {
                  onClose();
                  setClone(t);
                }}
              />
            ))}
          </>
        )}
      </BottomSheet>
      <CloneSheet guest={clone} onClose={() => setClone(undefined)} />
    </>
  );
}
