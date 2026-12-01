import type { UsageLevel } from "../components/ui/index.ts";
import type { SensorReading } from "./pve-types.ts";

/** lm-sensors reports 0 or absurd numbers (65261 °C) for thresholds a chip does not have. */
export const threshold = (v: number | undefined): number | undefined => (v !== undefined && v > 0 && v < 200 ? v : undefined);

/** Display-only limits for a chip that reports neither threshold (alerts do not use them). */
export const FALLBACK_HIGH_C = 85;
export const FALLBACK_CRIT_C = 100;

/**
 * How hot a reading is, by the chip's own limits, the same rules on Home and on the node
 * Overview (and the alert engine's): critical at `crit`; warning at `high` (critical when
 * there is no `crit` above it); with `crit` only, warning 10 °C below it.
 */
export function tempLevel(r: SensorReading | undefined): UsageLevel {
  if (!r) return "normal";
  let crit = threshold(r.crit);
  let high = threshold(r.high);
  if (crit === undefined && high === undefined) [high, crit] = [FALLBACK_HIGH_C, FALLBACK_CRIT_C];
  if (crit !== undefined && r.temp >= crit) return "crit";
  if (high !== undefined && r.temp >= high) return crit === undefined || crit <= high ? "crit" : "warn";
  if (crit !== undefined && high === undefined && r.temp >= crit - 10) return "warn";
  return "normal";
}
