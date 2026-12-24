import { Fragment } from "react";
import type { ReactNode } from "react";

/** The space between two short facts on one line ("CT 112   up 3d"). A real space, so copied
 *  text and screen readers keep the words apart, plus a margin the eye can see. Works inside a
 *  truncated line, where a flex gap would lose the ellipsis. */
export const Gap = () => <span className="mr-2"> </span>;

/** Short facts on one line, set apart by space. Empty items are left out. */
export function Meta({ items }: { items: readonly ReactNode[] }) {
  const shown = items.filter((i) => i !== undefined && i !== null && i !== false && i !== "");
  return shown.map((item, i) => (
    <Fragment key={i}>
      {i > 0 && <Gap />}
      {item}
    </Fragment>
  ));
}
