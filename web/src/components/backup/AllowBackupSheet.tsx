import { useQueryClient } from "@tanstack/react-query";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import { toast } from "../../lib/toast.ts";
import { addBackupContent } from "../../lib/backups.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { ConfirmSheet } from "../ui/index.ts";

/**
 * Adds `backup` to a storage's content types (`PUT storage/<id>`, the whole list plus the
 * config digest, so a change made meanwhile elsewhere is refused instead of overwritten).
 * `sameDiskAs`: storages on the same disk, where backups would not be a second copy.
 */
export function AllowBackupSheet({
  open,
  onClose,
  storage,
  sameDiskAs = [],
  failingDisk,
}: {
  open: boolean;
  onClose: () => void;
  storage: string;
  sameDiskAs?: string[];
  failingDisk?: string;
}) {
  const me = useSession();
  const client = useQueryClient();
  const warn = [
    sameDiskAs.length
      ? `${storage} is on the same disk as ${sameDiskAs.join(", ")}: backups there are not a second copy if that disk fails.`
      : "",
    failingDisk ? `Its disk ${failingDisk} reports SMART trouble.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <ConfirmSheet
      open={open}
      onClose={onClose}
      tone="default"
      title="Allow backups on this storage?"
      subject={storage}
      subjectDetail="Content types"
      message={
        <>
          Adds <span className="font-mono">backup</span> to what {storage} may hold, so backup jobs and one-off backups can write
          to it. Nothing is moved or deleted; the other content types stay. {warn}
        </>
      }
      confirmLabel="Allow backups"
      blocked={mutationBlock(me)}
      onConfirm={async () => {
        // Read the current list and digest right before writing: `content` replaces the whole list.
        const cfg = await pve.get<{ content?: string; digest?: string }>(pvePath("storage", storage)).catch((e: unknown) => {
          toast(`Could not read ${storage}`, { tone: "error", detail: errorMessage(e) });
          return undefined;
        });
        if (!cfg) return;
        await runTask(`Allow backups on ${storage}`, () => pve.put(pvePath("storage", storage), addBackupContent(cfg.content, cfg.digest)));
        void client.invalidateQueries({ queryKey: ["host", "backups"] });
      }}
    />
  );
}
