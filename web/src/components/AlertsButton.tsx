import { Bell, BellRing } from "lucide-react";
import { Link } from "react-router";
import { useOpenAlertCount } from "../lib/alerts.ts";
import { cx } from "../lib/cx.ts";

/** Header bell that opens /alerts, with the number of open alerts. */
export function AlertsButton() {
  const { count, critical } = useOpenAlertCount();
  const label = count ? `Alerts, ${count} open` : "Alerts";
  return (
    <Link
      to="/alerts"
      aria-label={label}
      title={label}
      className="relative inline-flex size-touch shrink-0 items-center justify-center rounded-control text-fg-2 transition-colors duration-100 active:bg-surface-2 active:text-fg"
    >
      {count ? <BellRing size={21} className={critical ? "text-err" : "text-warn"} aria-hidden /> : <Bell size={21} aria-hidden />}
      {count > 0 && (
        <span
          className={cx(
            "num absolute top-1.5 right-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-10 font-bold",
            critical ? "bg-err-solid text-white" : "bg-warn text-surface",
          )}
          aria-hidden
        >
          {count}
        </span>
      )}
    </Link>
  );
}
