/** On the Backups screen: the running test, and any temporary guest that could not be removed. */
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useBackupTests, useTestActions, type PublicRun } from "../../lib/backup-tests.ts";
import { errorMessage } from "../../lib/api.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { toast } from "../../lib/toast.ts";
import { Button, Card, ConfirmSheet, Section } from "../ui/index.ts";
import { TestProgress } from "./TestProgress.tsx";

const source = (r: PublicRun) => r.sourceName || `${GUEST_KIND[r.type].short} ${r.sourceVmid}`;

export function TestsCard() {
  const status = useBackupTests().data;
  const me = useSession();
  const { act } = useTestActions();
  const [busy, setBusy] = useState("");
  const [forget, setForget] = useState<PublicRun | null>(null);
  if (!status || (!status.active && !status.leftovers.length)) return null;

  const retry = async (id: string) => {
    setBusy(id);
    try {
      await act(id, "retry");
    } catch (e) {
      toast("Could not retry", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy("");
    }
  };

  return (
    <Section title="Restore tests">
      {status.leftovers.map((r) => (
        <Card key={r.id} className="mb-2">
          <div className="flex items-start gap-2.5">
            <TriangleAlert size={18} className="mt-0.5 shrink-0 text-err" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="text-15 font-semibold leading-snug">
                Guest <span className="num">{r.vmid}</span> ({r.name}) was left behind
              </div>
              <p tabIndex={-1} className="mt-0.5 select-text text-13 leading-snug text-fg-2">
                From testing a backup of {source(r)} on {r.node}. {r.leftover}
              </p>
            </div>
          </div>
          <div className="mt-3 flex gap-3 desk:justify-end desk:[&>*]:w-auto">
            <Button full disabled={!!mutationBlock(me)} onClick={() => setForget(r)}>
              Dismiss
            </Button>
            <Button full variant="primary" loading={busy === r.id} disabled={!!mutationBlock(me)} onClick={() => void retry(r.id)}>
              Retry cleanup
            </Button>
          </div>
        </Card>
      ))}
      {status.active && (
        <Card className="desk:max-w-2xl">
          <div className="mb-3 text-15 font-semibold leading-snug">Testing a backup of {source(status.active)}</div>
          <TestProgress run={status.active} />
        </Card>
      )}
      {forget && (
        <ConfirmSheet
          open
          onClose={() => setForget(null)}
          title="Stop showing this?"
          subject={`Guest ${forget.vmid}`}
          subjectDetail={`${forget.name} on ${forget.node}`}
          message="Nothing is deleted. If the guest is still there, remove it in Proxmox yourself."
          confirmLabel="Dismiss"
          onConfirm={() => act(forget.id, "forget").catch((e: unknown) => toast("Could not dismiss", { tone: "error", detail: errorMessage(e) }))}
        />
      )}
    </Section>
  );
}
