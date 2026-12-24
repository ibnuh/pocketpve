import { setHostId, getHostId } from "./host.ts";
import { forgetHost, recallHost, rememberHost } from "./host-memory.ts";
import { hostKnownDown } from "./overview.ts";
import { queryClient, selectedHostId } from "./queries.ts";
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
 *  sent to the previous host. Followed tasks belong to the old host, so they go too.
 *
 *  What the main screens showed is set aside per host and comes back with it
 *  (lib/host-memory.ts), so a switch does not blink through placeholders. */
export function switchHost(id: string): void {
  if (getHostId() === id) return;
  const from = selectedHostId();
  for (const queryKey of HOST_KEYS) void queryClient.cancelQueries({ queryKey });
  if (from) rememberHost(queryClient, from);
  setHostId(id);
  for (const queryKey of HOST_KEYS) queryClient.removeQueries({ queryKey });
  // A host that is down must look down, not like it did when it last answered.
  if (hostKnownDown(id)) forgetHost(id);
  else recallHost(queryClient, id);
  clearTrackedTasks();
}
