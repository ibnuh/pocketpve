import { cx } from "../../lib/cx.ts";
import { forecastLevel, fullHint, type ForecastBrief } from "../../lib/forecast.ts";
import { Gap } from "../ui/Meta.tsx";

/** " · full in ~9 d" after a storage's free space, when the forecast says under 60 days.
 *  The words carry the meaning; the colour (warning within 14 days, critical within 3) adds urgency. */
export function FullHint({ f }: { f: ForecastBrief | undefined }) {
  const text = fullHint(f);
  if (!text) return null;
  const level = forecastLevel(f);
  return (
    <span className={cx("whitespace-nowrap", level === "crit" ? "text-err" : level === "warn" ? "text-warn" : "text-fg-2")}>
     <Gap />
      {text}
    </span>
  );
}
