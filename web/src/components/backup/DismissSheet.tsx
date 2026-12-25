import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { setSkipped } from "../../lib/backups.ts";
import { errorMessage } from "../../lib/api.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import type { GuestType } from "../../lib/pve-types.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, Chip, SheetFooter } from "../ui/index.ts";

export interface DismissGuest {
  type: GuestType;
  vmid: number;
  name?: string;
}

const count = (n: number) => `${n} ${n === 1 ? "guest" : "guests"}`;

/** Marks guests as needing no backup, so nothing warns about theirs. All are picked at first. */
export function DismissSheet({ guests, onClose }: { guests: readonly DismissGuest[]; onClose: () => void }) {
  const client = useQueryClient();
  // Those left out, so that a guest that joins the list while the sheet is open shows as picked.
  const [out, setOut] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const picked = guests.filter((g) => !out.has(g.vmid));
  const toggle = (vmid: number) =>
    setOut((prev) => {
      const next = new Set(prev);
      if (!next.delete(vmid)) next.add(vmid);
      return next;
    });

  const dismiss = async () => {
    setBusy(true);
    try {
      await setSkipped(client, picked, true);
      onClose();
      toast(`Dismissed for ${count(picked.length)}`, { tone: "ok", detail: "Undo it on the Backups screen, under No backup needed." });
    } catch (e) {
      toast("Could not dismiss", { tone: "error", detail: errorMessage(e) });
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open
      onClose={onClose}
      title="Which guests need no backup?"
      footer={
        <SheetFooter onClose={onClose} busy={busy}>
          <Button variant="primary" full loading={busy} disabled={!picked.length} onClick={() => void dismiss()}>
            Dismiss <span className="num">{picked.length}</span>
          </Button>
        </SheetFooter>
      }
    >
      <p className="text-13 leading-snug text-fg-2">
        Backup warnings and backup age alerts stop for these guests, on every device. A new guest still gets them.
      </p>
      {guests.length > 1 && (
        <Button size="sm" variant="ghost" className="mt-2 -ml-2" onClick={() => setOut(picked.length ? new Set(guests.map((g) => g.vmid)) : new Set())}>
          {picked.length ? "Select none" : "Select all"}
        </Button>
      )}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {guests.map((g) => (
          <Chip key={g.vmid} selected={!out.has(g.vmid)} onClick={() => toggle(g.vmid)}>
            <span className="num">{g.vmid}</span> {g.name || GUEST_KIND[g.type].short}
          </Chip>
        ))}
      </div>
    </BottomSheet>
  );
}
