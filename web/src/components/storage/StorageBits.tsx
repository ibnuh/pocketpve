import { splitContent, contentLabel } from "../../lib/storage-queries.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { StatusBadge } from "../ui/index.ts";

/** "available" / "offline" / "disabled" pill plus "shared" when it applies. */
export function StorageState({ st }: { st: Pick<NodeStorage, "active" | "enabled" | "shared"> }) {
  return (
    <>
      {st.enabled === 0 ? (
        <StatusBadge tone="off" label="disabled" />
      ) : st.active === 0 ? (
        <StatusBadge tone="err" label="offline" />
      ) : (
        <StatusBadge tone="ok" label="active" />
      )}
      {st.shared === 1 && <StatusBadge tone="accent" label="shared" />}
    </>
  );
}

/** Content types a storage accepts, as small static labels. */
export function ContentTags({ content }: { content: string | undefined }) {
  const types = splitContent(content);
  if (types.length === 0) return null;
  return (
    <>
      {types.map((t) => (
        <span key={t} className="inline-flex h-[22px] shrink-0 items-center rounded-chip bg-surface-3 px-1.5 text-2xs font-medium text-fg-2">
          {contentLabel(t, true)}
        </span>
      ))}
    </>
  );
}
