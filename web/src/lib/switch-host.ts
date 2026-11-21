import { setHostId, getHostId } from "./host.ts";
import { queryClient } from "./queries.ts";
import { clearTrackedTasks } from "./tasks.ts";

/** Everything cached per Proxmox host. New host-specific queries go under ["pve", ...]
 *  (or ["host", ...]) and are covered without further work. Data about every host
 *  (["me"], ["alerts", ...], ["overview"]) must stay outside these two keys: it is kept. */
const HOST_KEYS = [["pve"], ["host"]] as const;

/** Switches the Proxmox host this device works on.
 *
 *  The cache is dropped rather than keyed by host: keys would have to carry the host in
 *  every query (and every one added later), one forgotten key shows the other host's data,
 *  and `keepPreviousData` would still show the old host's data while the new one loads.
 *  Dropping covers every ["pve"] key at once; the app shell remounts the screen (keyed by
 *  host) so no observer keeps a previous result, and `request()` discards reads that were
 *  sent to the previous host. Followed tasks belong to the old host, so they go too. */
export function switchHost(id: string): void {
  if (getHostId() === id) return;
  for (const queryKey of HOST_KEYS) void queryClient.cancelQueries({ queryKey });
  setHostId(id);
  for (const queryKey of HOST_KEYS) queryClient.removeQueries({ queryKey });
  clearTrackedTasks();
}
