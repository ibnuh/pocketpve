/** The upgrade terminal starts `apt-get dist-upgrade` the moment it opens, so it may only
 *  open right after the confirmation on the Updates tab. That confirmation arms it here, in
 *  memory: a reload, a bookmark or going back through history finds it disarmed. */
export const ARM_MS = 30_000;

let armedAt = 0;

export function armUpgrade(now = Date.now()): void {
  armedAt = now;
}

export function upgradeArmed(now = Date.now()): boolean {
  return armedAt > 0 && now >= armedAt && now - armedAt < ARM_MS;
}

/** Called once the terminal has taken the confirmation: it is good for one run. */
export function disarmUpgrade(): void {
  armedAt = 0;
}
