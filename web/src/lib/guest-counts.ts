/** How many guests each filter of the guest list held last time, per host. Only numbers: the
 *  chips keep that much room while the list loads, so they do not widen when it arrives.
 *  Dropped on sign-out and app lock (host-memory.ts). */
export type GuestCounts = Record<"all" | "running" | "stopped" | "qemu" | "lxc", number>;

/** Before this device has seen the host: two digits in total and running, one elsewhere. */
export const UNSEEN_COUNTS: GuestCounts = { all: 10, running: 10, stopped: 0, qemu: 0, lxc: 0 };

const PREFIX = "pocketpve.guestCounts.";
const key = (host: string | null) => `${PREFIX}${host ?? ""}`;

export function readGuestCounts(host: string | null): GuestCounts {
  try {
    const v = JSON.parse(localStorage.getItem(key(host)) ?? "null") as Partial<GuestCounts> | null;
    const keys = Object.keys(UNSEEN_COUNTS) as (keyof GuestCounts)[];
    return v && keys.every((k) => Number.isInteger(v[k])) ? (v as GuestCounts) : UNSEEN_COUNTS;
  } catch {
    return UNSEEN_COUNTS;
  }
}

export function keepGuestCounts(host: string | null, counts: GuestCounts): void {
  try {
    localStorage.setItem(key(host), JSON.stringify(counts));
  } catch {
    // Storage refused: the chips widen once, as on a first visit.
  }
}

export function forgetGuestCounts(): void {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  } catch {
    // Nothing was kept either.
  }
}
