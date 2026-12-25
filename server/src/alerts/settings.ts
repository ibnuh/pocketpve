/** Alert settings: defaults, normalisation of stored data and validation of API patches. */
import { DEFAULT_SETTINGS, RULES, type AlertSettings, type Mute, type RuleId } from "./types.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Stored settings over the defaults; anything malformed falls back to its default. */
export function normalizeSettings(raw: unknown): AlertSettings {
  const result = applySettingsPatch(structuredClone(DEFAULT_SETTINGS), isRecord(raw) ? raw : {}, true);
  return "settings" in result ? result.settings : structuredClone(DEFAULT_SETTINGS);
}

export const MAX_MUTES = 500;

const shortString = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** One stored or submitted mute, or the reason it is not one. */
function parseMute(v: unknown): Mute | string {
  if (!isRecord(v)) return "must be an object";
  if (!shortString(v.host, 100)) return "host must be a host id";
  if (!RULES.includes(v.rule as RuleId) || v.rule === "unreachable") return "rule must be an alert rule other than unreachable";
  if (!shortString(v.subject, 300)) return "subject must be a non-empty string";
  const label = shortString(v.label, 200) ? v.label : v.subject;
  const createdAt = typeof v.createdAt === "number" && Number.isFinite(v.createdAt) ? v.createdAt : 0;
  return { host: v.host, rule: v.rule as RuleId, subject: v.subject, label, createdAt };
}

const muteKey = (m: Mute) => `${m.host}\n${m.rule}\n${m.subject}`;

/** Adds a mute unless the same host, rule and subject is already muted. */
export function addMute(list: readonly Mute[], mute: Mute): Mute[] {
  return list.some((m) => muteKey(m) === muteKey(mute)) ? [...list] : [...list, mute].slice(-MAX_MUTES);
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Merges a partial `{ storage: { warnPct: 85 } }` into `current`. With `lenient`, bad values
 * are skipped; otherwise they are reported per field (`storage.warnPct`).
 */
export function applySettingsPatch(
  current: AlertSettings,
  patch: unknown,
  lenient = false,
): { settings: AlertSettings } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const next = structuredClone(current);
  if (!isRecord(patch)) return { errors: { body: "must be a JSON object" } };

  const bool = (path: string, v: unknown, set: (b: boolean) => void) => {
    if (v === undefined) return;
    if (typeof v === "boolean") set(v);
    else errors[path] = "must be true or false";
  };
  const whole = (path: string, v: unknown, min: number, max: number, set: (n: number) => void) => {
    if (v === undefined) return;
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) set(v);
    else errors[path] = `must be a whole number from ${min} to ${max}`;
  };
  const section = (name: keyof AlertSettings): Record<string, unknown> | undefined => {
    const v = patch[name];
    if (v === undefined) return undefined;
    if (isRecord(v)) return v;
    errors[name] = "must be an object";
    return undefined;
  };

  for (const rule of RULES) {
    const s = section(rule);
    if (s) bool(`${rule}.enabled`, s.enabled, (b) => (next[rule].enabled = b));
  }
  const tf = section("taskFailed");
  if (tf) bool("taskFailed.backupsOnly", tf.backupsOnly, (b) => (next.taskFailed.backupsOnly = b));

  const st = section("storage");
  if (st) {
    whole("storage.warnPct", st.warnPct, 50, 99, (n) => (next.storage.warnPct = n));
    whole("storage.critPct", st.critPct, 51, 100, (n) => (next.storage.critPct = n));
    if (!errors["storage.warnPct"] && !errors["storage.critPct"] && next.storage.critPct <= next.storage.warnPct)
      errors["storage.critPct"] = "must be above the warning level";
  }

  const temp = section("temperature");
  if (temp && temp.threshold !== undefined) {
    if (temp.threshold === "crit" || temp.threshold === "high") next.temperature.threshold = temp.threshold;
    else errors["temperature.threshold"] = 'must be "crit" or "high"';
  }

  const un = section("unreachable");
  if (un) whole("unreachable.checks", un.checks, 1, 60, (n) => (next.unreachable.checks = n));

  const fc = section("storageForecast");
  if (fc) {
    whole("storageForecast.warnDays", fc.warnDays, 2, 90, (n) => (next.storageForecast.warnDays = n));
    whole("storageForecast.critDays", fc.critDays, 1, 60, (n) => (next.storageForecast.critDays = n));
    if (!errors["storageForecast.warnDays"] && !errors["storageForecast.critDays"] && next.storageForecast.critDays >= next.storageForecast.warnDays)
      errors["storageForecast.critDays"] = "must be fewer days than the warning";
  }

  const ba = section("backupAge");
  if (ba) whole("backupAge.days", ba.days, 1, 60, (n) => (next.backupAge.days = n));

  bool("notifyResolved", patch.notifyResolved, (b) => (next.notifyResolved = b));

  const q = section("quietHours");
  if (q) {
    bool("quietHours.enabled", q.enabled, (b) => (next.quietHours.enabled = b));
    for (const key of ["start", "end"] as const) {
      const v = q[key];
      if (v === undefined) continue;
      if (typeof v === "string" && TIME.test(v)) next.quietHours[key] = v;
      else errors[`quietHours.${key}`] = "must be a time like 07:00";
    }
    if (!errors["quietHours.start"] && !errors["quietHours.end"] && next.quietHours.start === next.quietHours.end)
      errors["quietHours.end"] = "must differ from the start";
  }

  // The whole list: unmuting is a PUT of the list without that entry.
  if (patch.muted !== undefined) {
    if (!Array.isArray(patch.muted)) errors.muted = "must be a list";
    else if (patch.muted.length > MAX_MUTES) errors.muted = `must have at most ${MAX_MUTES} entries`;
    else {
      const list: Mute[] = [];
      patch.muted.forEach((raw, i) => {
        const m = parseMute(raw);
        if (typeof m === "string") errors[`muted.${i}`] = m;
        else if (!list.some((x) => muteKey(x) === muteKey(m))) list.push(m);
      });
      next.muted = list;
    }
  }

  if (Object.keys(errors).length && !lenient) return { errors };
  if (lenient && next.storage.critPct <= next.storage.warnPct) next.storage = { ...DEFAULT_SETTINGS.storage, enabled: next.storage.enabled };
  if (lenient && next.quietHours.start === next.quietHours.end) next.quietHours = { ...DEFAULT_SETTINGS.quietHours };
  if (lenient && next.storageForecast.critDays >= next.storageForecast.warnDays)
    next.storageForecast = { ...DEFAULT_SETTINGS.storageForecast, enabled: next.storageForecast.enabled };
  return { settings: next };
}
