/** Finding guests by address, for the quick switcher and the guest list. Pure. How the switcher
 *  ranks what it finds is in `quick-rank.ts`, which loads with its dialog. */

/** Digits and dots, or a piece of an IPv6 address, with a separator: worth reading addresses for. */
export const isAddressWord = (w: string): boolean => w.length >= 3 && (/^\d*(\.\d*)+$/.test(w) || /^[\da-f]*(:[\da-f]*)+$/i.test(w));
export const wantsAddresses = (query: string): boolean => query.split(/\s+/).some(isAddressWord);

/** The first address a query names, to show on the row. */
export function matchingAddress(addresses: readonly string[] | undefined, query: string): string | undefined {
  if (!addresses?.length) return undefined;
  const words = query.toLowerCase().split(/\s+/).filter(isAddressWord);
  return addresses.find((a) => words.some((w) => a.toLowerCase().includes(w)));
}
