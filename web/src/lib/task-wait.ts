/** Run something after a PVE task has finished well: "start after clone" (PVE's clone has
 *  no `start` parameter). The task itself is tracked by runTask's pill; this only waits. */
import { pve, pvePath } from "./api.ts";
import { lockPreference } from "./applock.ts";
import { getHostId } from "./host.ts";
import { pageVisible } from "./page-visible.ts";
import type { TaskStatus } from "./pve-types.ts";
import { parseUpid } from "./tasks.ts";

const POLL_MS = 2000;
/** Give up waiting after this long (a big full clone can take a while). */
const MAX_WAIT_MS = 2 * 60 * 60 * 1000;

/** Whether the task ended OK (or with warnings); false when it failed, vanished, the device
 *  switched host meanwhile, or it took longer than two hours. */
export async function waitForTask(upid: string, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<boolean> {
  const parsed = parseUpid(upid);
  if (!parsed) return false;
  const host = getHostId();
  const until = Date.now() + MAX_WAIT_MS;
  let failures = 0;
  while (Date.now() < until) {
    await sleep(POLL_MS);
    // Each request restarts the app lock's timer. Without a lock the wait goes on in the background.
    if (lockPreference() !== null) await pageVisible();
    if (getHostId() !== host) return false;
    try {
      const s = await pve.get<TaskStatus>(pvePath("nodes", parsed.node, "tasks", upid, "status"));
      failures = 0;
      if (s.status === "stopped") return s.exitstatus === "OK" || /^WARNINGS/i.test(s.exitstatus ?? "");
    } catch {
      if (++failures >= 10) return false;
    }
  }
  return false;
}
