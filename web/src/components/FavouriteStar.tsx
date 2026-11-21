import { Star } from "lucide-react";
import { isFavourite, toggle, useFavourites } from "../lib/favourites.ts";
import { guestName } from "../lib/guests.ts";
import { useCurrentHostId } from "../lib/overview.ts";
import type { GuestResource } from "../lib/pve-types.ts";
import { toast } from "../lib/toast.ts";
import { IconButton, SheetAction } from "./ui/index.ts";

type GuestRef = Pick<GuestResource, "type" | "vmid" | "name">;

/** Whether the guest (on the selected host) is a favourite, and a toggle for it. */
function useStar(g: GuestRef): { on: boolean; flip: (announce?: boolean) => void } {
  const host = useCurrentHostId();
  const list = useFavourites();
  const on = !!host && isFavourite(list, { host, type: g.type, vmid: g.vmid });
  const flip = (announce = false) => {
    if (!host) return;
    const fav = { host, type: g.type, vmid: g.vmid, ...(g.name ? { name: g.name } : {}) };
    toggle(fav);
    if (announce) toast(on ? `${guestName(g)} removed from favourites` : `${guestName(g)} added to favourites`, { tone: "ok" });
  };
  return { on, flip };
}

const icon = (on: boolean, size: number) => (
  <Star size={size} className={on ? "fill-current text-accent" : undefined} aria-hidden />
);

/** Star in the guest detail header. */
export function FavouriteButton({ guest }: { guest: GuestRef }) {
  const { on, flip } = useStar(guest);
  return (
    <IconButton
      label={on ? "Remove from favourites" : "Add to favourites"}
      aria-pressed={on}
      icon={icon(on, 21)}
      onClick={() => flip()}
    />
  );
}

/** Row in a guest's action sheet. */
export function FavouriteSheetAction({ guest, onDone }: { guest: GuestRef; onDone: () => void }) {
  const { on, flip } = useStar(guest);
  return (
    <SheetAction
      icon={icon(on, 18)}
      label={on ? "Remove from favourites" : "Add to favourites"}
      description={on ? undefined : "Show it on Home"}
      onClick={() => {
        onDone();
        flip(true);
      }}
    />
  );
}
