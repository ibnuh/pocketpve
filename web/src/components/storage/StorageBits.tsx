import { splitContent, contentLabel } from "../../lib/storage-queries.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { Meta, StatusBadge } from "../ui/index.ts";

/** What is unusual about a storage: "offline" or "disabled". An active one says nothing. */
export function StorageState({ st }: { st: Pick<NodeStorage, "active" | "enabled"> }) {
  if (st.enabled === 0) return <StatusBadge tone="off" label="disabled" />;
  return st.active === 0 ? <StatusBadge tone="err" label="offline" /> : null;
}

/** What a storage accepts, and whether every node shares it, as one plain line. */
export function StorageContent({ st }: { st: Pick<NodeStorage, "content" | "shared"> }) {
  const types = splitContent(st.content).map((t) => contentLabel(t, true));
  if (types.length === 0 && st.shared !== 1) return null;
  return (
    <span className="text-13 leading-snug text-fg-2">
      <Meta items={[types.join(", "), st.shared === 1 && "shared"]} />
    </span>
  );
}
