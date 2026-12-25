import { useEffect, useState } from "react";
import { formatOf, provisioned, times } from "../../lib/capacity.ts";
import { useStorageContent } from "../../lib/storage-queries.ts";
import { recallHeight, rememberHeight } from "../node/layout-memory.ts";
import { Skeleton } from "../ui/index.ts";

/** Total size of the guest disks on a thin storage against its capacity, from the content list
 *  the page loads anyway. */
export function Provisioned({ node, storage, total }: { node: string; storage: string; total: number }) {
  const content = useStorageContent(node, storage);
  const sum = content.data && provisioned(content.data);
  // A token that may not see guest disks gets no line: remembered, so no room is held next time.
  const name = `provisioned.${node}.${storage}`;
  const [absent] = useState(() => recallHeight(name) === 0);
  const loaded = content.data !== undefined;
  useEffect(() => {
    if (loaded) rememberHeight(name, sum === undefined ? 0 : 1);
  }, [loaded, name, sum]);

  if (sum === undefined && (loaded || content.isError || absent)) return null;
  return (
    <div className="num mt-2 text-13 leading-snug text-fg-2">
      {sum === undefined ? <Skeleton className="inline-block h-3 w-48 align-middle" /> : `Provisioned ${formatOf(sum, total)} (${times(sum, total)})`}
    </div>
  );
}
