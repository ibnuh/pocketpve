import { useState } from "react";
import { resultLine, useBackupTests, useTestActions, useTestPlan } from "../../lib/backup-tests.ts";
import { errorMessage } from "../../lib/api.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import { Notice } from "../guest/shared.tsx";
import { BottomSheet, Button, KeyValue, Meta, Select, Skeleton } from "../ui/index.ts";
import { TestProgress } from "./TestProgress.tsx";

export interface TestTarget {
  node: string;
  volid: string;
}

/** What a test will do, its progress and its result. Loaded on first use. */
export default function TestSheet({ target, open, onClose }: { target: TestTarget; open: boolean; onClose: () => void }) {
  const status = useBackupTests().data;
  const { start } = useTestActions();
  const [storage, setStorage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const active = status?.active?.volid === target.volid ? status.active : null;
  const ended = status?.last?.volid === target.volid ? status.last : null;
  const planQ = useTestPlan(target.node, target.volid, storage, `${status?.active?.id ?? ""}${ended?.at ?? ""}`, open && !!status && !active);
  const plan = planQ.data;
  const result = status?.results.find((r) => r.volid === target.volid);
  const leftover = status?.leftovers.find((r) => r.volid === target.volid);

  const run = async () => {
    if (!plan?.planId) return;
    setBusy(true);
    setError(undefined);
    try {
      await start(plan.planId);
    } catch (e) {
      setError(errorMessage(e));
      void planQ.refetch();
    } finally {
      setBusy(false);
    }
  };

  const subject = active ?? plan;
  const chosen = plan?.storages.find((s) => s.storage === plan.storage);
  return (
    <BottomSheet
      pad="none"
      open={open}
      onClose={onClose}
      locked={busy}
      title="Test this backup"
      subtitle={subject ? <Meta items={[`${GUEST_KIND[subject.type].short} ${subject.sourceVmid} ${subject.sourceName}`, formatDateTime(subject.backupTime)]} /> : undefined}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            {active ? "Close" : "Cancel"}
          </Button>
          {!active && (
            <Button variant="primary" full loading={busy} disabled={!plan?.planId || planQ.isFetching} onClick={() => void run()}>
              Start the test
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4 px-gutter pt-1 pb-4">
        {active ? (
          <TestProgress run={active} />
        ) : (
          <>
            {ended?.outcome === "cancelled" && <Notice>The last test of this backup did not finish: {ended.message}.</Notice>}
            {result && (
              <Notice tone={result.outcome === "passed" ? "info" : "warn"} copyable>
                <span data-testid="test-result">{resultLine(result)}</span>
              </Notice>
            )}
            {leftover && <Notice tone="warn" copyable>Guest {leftover.vmid} ({leftover.name}) was left behind. {leftover.leftover}</Notice>}
            {error && <Notice tone="warn" copyable>{error}</Notice>}
            <p className="text-15 leading-snug">The backup is restored to a temporary guest, started without a network, watched for 60 s, then deleted. The guest and the backup are not changed.</p>
            {plan?.blocked && <Notice tone="blocked">{plan.blocked}</Notice>}
            {planQ.isError && <Notice tone="warn" copyable>{errorMessage(planQ.error)}</Notice>}
            {plan && plan.storages.length > 0 && (
              <Select
                label="Restore to storage"
                value={plan.storage}
                onChange={setStorage}
                options={plan.storages.map((s) => ({ value: s.storage, label: `${s.storage} (${formatBytes(s.avail)} free)` }))}
              />
            )}
          </>
        )}
      </div>
      {!active &&
        (plan ? (
          <KeyValue
            className="border-y border-line"
            items={[
              { label: "Temporary guest", value: <span className="num"><Meta items={[plan.vmid, plan.name]} /></span>, wrap: true },
              { label: "Network", value: "None: removed before it starts", wrap: true },
              { label: "Afterwards", value: "Stopped and deleted", wrap: true },
              {
                label: "Space",
                value: <span className="num">{`${plan.spaceNeeded === null ? "unknown" : formatBytes(plan.spaceNeeded)} needed, ${chosen ? formatBytes(chosen.avail) : "?"} free`}</span>,
                wrap: true,
              },
              { label: "Memory", value: <span className="num">{`${formatBytes(plan.memoryNeeded)} needed, ${formatBytes(plan.memoryAvailable)} free on ${plan.node}`}</span>, wrap: true },
            ]}
          />
        ) : planQ.isFetching || !status ? (
          <div className="space-y-2 px-gutter pb-4" aria-busy>
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-4 w-56" />
          </div>
        ) : null)}
    </BottomSheet>
  );
}
