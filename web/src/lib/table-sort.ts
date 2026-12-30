export type SortValue = string | number | undefined | null;
export type Dir = "asc" | "desc";

/** A sorted copy. Rows without a value come last in both directions; ties keep their order. */
export function sortRows<T>(rows: readonly T[], value: (row: T) => SortValue, dir: Dir): T[] {
  const sign = dir === "asc" ? 1 : -1;
  const missing = (v: SortValue) => v === undefined || v === null || v === "" || Number.isNaN(v);
  return rows
    .map((row) => ({ row, v: value(row) }))
    .sort((a, b) => {
      const [ma, mb] = [missing(a.v), missing(b.v)];
      if (ma || mb) return Number(ma) - Number(mb);
      if (typeof a.v === "number" && typeof b.v === "number") return sign * (a.v - b.v);
      return sign * String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: "base" });
    })
    .map((x) => x.row);
}
