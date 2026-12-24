/** The upgrade terminal starts `apt-get dist-upgrade` the moment it opens, so it may only
 *  open right after the confirmation on the Updates tab. That confirmation arms it here, in
 *  memory: a reload, a bookmark or going back through history finds it disarmed. */
export const ARM_MS = 30_000;

let armedAt = 0;
let armedFor = "node";

/** `target`: "node" for the host, `ct:<vmid>` for a container. */
export function armUpgrade(now = Date.now(), target = "node"): void {
  armedAt = now;
  armedFor = target;
}

export function upgradeArmed(now = Date.now(), target = "node"): boolean {
  return armedFor === target && armedAt > 0 && now >= armedAt && now - armedAt < ARM_MS;
}

/** Called once the terminal has taken the confirmation: it is good for one run. */
export function disarmUpgrade(): void {
  armedAt = 0;
}
