/** Y axis for charts that are not in bytes (see format.ts binaryTicks for those): round steps,
 *  and a top tick at or above the peak, so the peak can always be read against a label. */
export function niceTicks(min: number, max: number, maxTicks = 3): { ticks: number[]; max: number } {
  const n = Math.max(1, Math.floor(maxTicks));
  // Nothing above the floor (all zero, or no data): a range of one.
  const span = Number.isFinite(max) && max > min ? max - min : 1;
  const raw = span / n;
  const unit = 10 ** Math.floor(Math.log10(raw));
  // Float error just above a round number must not jump to the next step.
  // No 0.025: two decimals would print it as 0.03.
  const step = ([1, 2, 2.5, 5].find((s) => (s !== 2.5 || unit >= 0.1) && s * unit >= raw * (1 - 1e-9)) ?? 10) * unit;
  const count = Math.max(1, Math.ceil(span / step - 1e-9));
  // toPrecision: 3 * 0.1 is 0.30000000000000004.
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((min + i * step).toPrecision(12)));
  return { ticks, max: ticks[count]! };
}

/** Indexes of samples with no neighbour on either side, for uPlot's point marks. */
export function isolatedPoints(values: ArrayLike<number | null | undefined>): number[] {
  const has = (i: number) => typeof values[i] === "number" && Number.isFinite(values[i]);
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) if (has(i) && !has(i - 1) && !has(i + 1)) out.push(i);
  return out;
}
