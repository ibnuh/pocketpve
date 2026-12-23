import { Check, Circle, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { testSteps, useTestActions, type PublicRun } from "../../lib/backup-tests.ts";
import { errorMessage } from "../../lib/api.ts";
import { useNow } from "../../lib/hooks.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { toast } from "../../lib/toast.ts";
import { Button } from "../ui/index.ts";

/** A running test: its steps in words, and Cancel (which still cleans up). */
export function TestProgress({ run }: { run: PublicRun }) {
  const now = useNow(1000);
  const me = useSession();
  const { act } = useTestActions();
  const [busy, setBusy] = useState(false);
  const cleaning = run.phase === "stop" || run.phase === "delete";
  const cancel = async () => {
    setBusy(true);
    try {
      await act(run.id, "cancel");
    } catch (e) {
      toast("Could not cancel", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="test-progress">
      <ol className="space-y-2.5">
        {testSteps(run, now).map((s) => (
          <li key={s.label} aria-current={s.state === "now" ? "step" : undefined} className={`flex items-start gap-2.5 text-15 leading-snug ${s.state === "todo" ? "text-fg-3" : ""}`}>
            <span className="mt-0.5 shrink-0" aria-hidden>
              {s.state === "done" ? <Check size={16} className="text-ok" /> : s.state === "now" ? <LoaderCircle size={16} className="animate-spin text-accent" /> : <Circle size={16} />}
            </span>
            <span className="num">
              {s.label}
              {s.state === "done" && <span className="sr-only"> (done)</span>}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-13 leading-snug text-fg-2">The test runs on the server. You can close the app.</p>
      <Button className="mt-3" full loading={busy} disabled={run.cancel || cleaning || !!mutationBlock(me)} onClick={() => void cancel()}>
        {run.cancel ? "Cancelling, cleaning up…" : cleaning ? "Cleaning up…" : "Cancel the test"}
      </Button>
    </div>
  );
}
