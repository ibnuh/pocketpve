/**
 * Guests marked "no backup needed", pure: the backup coverage without warnings about them.
 * The web app uses `isSkipped` too.
 */
import type { Coverage, GuestCoverage } from "./backups.ts";

export interface BackupSkip {
  type: "qemu" | "lxc";
  vmid: number;
  /** Its name when it was marked: another guest that gets this id later is not meant. */
  name?: string;
}

interface GuestRef {
  type?: string;
  vmid: number;
  name?: string;
}

/** A name that either side does not know (a guest on an offline node) says nothing. */
export const isSkip = (s: BackupSkip, g: GuestRef): boolean => s.vmid === g.vmid && s.type === g.type && (!s.name || !g.name || s.name === g.name);

export const isSkipped = (skips: readonly BackupSkip[], g: GuestRef): boolean => skips.some((s) => isSkip(s, g));

/** The per-guest counts of a coverage summary. */
export function countGuests(guests: readonly GuestCoverage[]) {
  const real = guests.filter((g) => !g.template);
  const count = (is: (g: GuestCoverage) => boolean) => real.filter(is).length;
  return {
    guests: real.length,
    skipped: count((g) => g.skipped),
    stale: count((g) => g.stale),
    unknown: count((g) => g.unknown),
    noJob: count((g) => g.noJob),
    singleCopy: count((g) => g.singleCopy),
    onDegradedOnly: count((g) => g.onDegradedOnly),
  };
}

/** The coverage with nothing held against the skipped guests. What is known of their backups stays. */
export function applySkips(c: Coverage, skips: readonly BackupSkip[]): Coverage {
  if (!skips.length) return c;
  const guests = c.guests.map((g) =>
    !g.template && isSkipped(skips, g)
      ? { ...g, skipped: true, stale: false, unknown: false, noJob: false, jobUnknown: false, singleCopy: false, onDegradedOnly: false }
      : g,
  );
  return { ...c, guests, summary: { ...c.summary, ...countGuests(guests) } };
}
