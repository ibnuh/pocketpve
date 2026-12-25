import type { RrdTimeframe } from "../../lib/queries.ts";

export const TIMEFRAMES: { value: RrdTimeframe; label: string; long: string }[] = [
  { value: "hour", label: "1h", long: "last hour" },
  { value: "day", label: "1d", long: "last day" },
  { value: "week", label: "1w", long: "last week" },
  { value: "month", label: "1m", long: "last month" },
  { value: "year", label: "1y", long: "last year" },
];
export const TF_VALUES = TIMEFRAMES.map((t) => t.value);

/** Under the timeframe control of the Metrics tabs. One line at 360 px. */
export const CAPTION = "Averaged points; peaks can be higher";
