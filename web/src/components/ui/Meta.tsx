import { Fragment } from "react";
import type { ReactNode } from "react";

/** Between two short facts on one line: "CT 112 · up 3d". */
export const Gap = () => " · ";

/** Short facts on one line, with a dot between them. Empty items are left out. */
export function Meta({ items }: { items: readonly ReactNode[] }) {
  const shown = items.filter((i) => i !== undefined && i !== null && i !== false && i !== "");
  return shown.map((item, i) => (
    <Fragment key={i}>
      {i > 0 && <Gap />}
      {item}
    </Fragment>
  ));
}
