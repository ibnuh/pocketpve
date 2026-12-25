import { useMemo } from "react";
import { formatBytes } from "../../lib/format.ts";
import type { RrdRow } from "../../lib/node-queries.ts";
import type { RrdTimeframe } from "../../lib/queries.ts";
import { PERIOD_S, transferred } from "../../lib/rrd-stats.ts";
import { Gap } from "../ui/index.ts";

const PERIOD_NAME: Record<RrdTimeframe, string> = { hour: "Last hour", day: "Last 24 hours", week: "Last 7 days", month: "Last 30 days", year: "Last 365 days" };

/** What the two rates of a chart add up to over the period. The line keeps its height when
 *  there is nothing to say. `rows`: the raw AVERAGE rows of `timeframe`. */
export function TransferTotal({ rows, timeframe, keys, words }: { rows: RrdRow[] | undefined; timeframe: RrdTimeframe; keys: readonly [string, string]; words: readonly [string, string] }) {
  const [a, b] = keys;
  const sums = useMemo(() => {
    if (!rows) return null;
    const first = transferred(rows, a, PERIOD_S[timeframe]);
    const second = transferred(rows, b, PERIOD_S[timeframe]);
    return first && second ? { first, second } : null;
  }, [rows, timeframe, a, b]);

  return (
    <p className="num mt-2 min-h-4 px-1 text-2xs leading-4 text-fg-3">
      {sums && (
        <>
          {PERIOD_NAME[timeframe]}: {(sums.first.partial || sums.second.partial) && "at least "}
          {formatBytes(sums.first.bytes)} {words[0]}
          <Gap />
          {formatBytes(sums.second.bytes)} {words[1]}
        </>
      )}
    </p>
  );
}
