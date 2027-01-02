/** Settings > Notifications > Quiet hours: when only critical notifications go out. */
import { useEffect, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { useAlertSettings, useUpdateAlertSettings, type AlertSettings } from "../../lib/alerts.ts";
import { toast } from "../../lib/toast.ts";
import { Card, ErrorState, Skeleton, Switch } from "../ui/index.ts";
import { TimeField } from "./TimeField.tsx";

export function QuietHours() {
  const q = useAlertSettings();
  const update = useUpdateAlertSettings();
  const saved = q.data?.quietHours;
  const [edited, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  // `edited` is one frame behind the first answer.
  const draft = edited ?? saved;

  if (!draft && q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!draft) return <Skeleton className="h-24 w-full" />;

  const same = draft.start === draft.end;
  // Optimistic like the rules; times that cannot be saved stay in the form with the reason.
  const change = (patch: Partial<AlertSettings["quietHours"]>) => {
    const next = { ...draft, ...patch };
    // Times that cannot be saved must not keep the switch from turning off.
    if (next.start === next.end && !next.enabled) Object.assign(next, { start: saved!.start, end: saved!.end });
    setDraft(next);
    if (next.start === next.end) return;
    update.mutate(
      { quietHours: next },
      {
        onError: (e) => {
          setDraft(saved);
          toast("Could not save", { tone: "error", detail: errorMessage(e) });
        },
      },
    );
  };
  const time = (key: "start" | "end", label: string, error?: string) => (
    <TimeField label={label} value={draft[key]} saving={update.isPending} onSave={(v) => change({ [key]: v })} error={error} />
  );

  return (
    <Card>
      <Switch
        label="Hold back warnings"
        description="Critical alerts still come through. The others wait and arrive as one message when quiet hours end."
        checked={draft.enabled}
        onChange={(enabled) => change({ enabled })}
      />
      {draft.enabled && (
        <div className="pt-2">
          <div className="grid max-w-96 grid-cols-2 gap-3">
            {time("start", "From")}
            {time("end", "Until", same ? "Must differ from the start" : undefined)}
          </div>
          <p className="mt-1.5 text-13 text-fg-3">In the server's time zone.</p>
        </div>
      )}
    </Card>
  );
}
