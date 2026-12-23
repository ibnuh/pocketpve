/**
 * Requests from agent tokens that wait for the owner. Approve runs exactly the stored
 * request, once, on the server; deny drops it. Pending ones first, then the recent decisions.
 */
import { Check, Hand, X } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { errorMessage } from "../lib/api.ts";
import { RISKY_ACTIONS, useApprovals, useDecideApproval, type Approval, type ApprovalStatus } from "../lib/agents.ts";
import { formatRelative } from "../lib/format.ts";
import type { Tone } from "../lib/guests.ts";
import { useNow } from "../lib/hooks.ts";
import { toast } from "../lib/toast.ts";
import { cx } from "../lib/cx.ts";
import { Button, Card, ConfirmSheet, EmptyState, ErrorState, Page, Section, SkeletonRows, StatusBadge } from "../components/ui/index.ts";

const STATUS: Record<ApprovalStatus, { tone: Tone; label: string }> = {
  pending: { tone: "warn", label: "waiting" },
  approved: { tone: "accent", label: "running" },
  executed: { tone: "ok", label: "done" },
  failed: { tone: "err", label: "failed" },
  denied: { tone: "off", label: "denied" },
  expired: { tone: "off", label: "timed out" },
  cancelled: { tone: "off", label: "cancelled" },
};

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function timeLeft(ms: number): string {
  if (ms <= 0) return "timing out";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s left`;
  return `${Math.ceil(s / 60)} min left`;
}

function taskLink(a: Approval): string | null {
  const upid = a.result?.upid;
  return upid ? `/tasks/${encodeURIComponent(upid)}?host=${encodeURIComponent(a.hostId)}` : null;
}

function Result({ a }: { a: Approval }) {
  const link = taskLink(a);
  if (a.status === "executed")
    return link ? (
      <Link to={link} className="inline-flex min-h-touch items-center text-sm font-medium text-accent">
        Open the task
      </Link>
    ) : (
      <p className="text-sm text-fg-2">Done.</p>
    );
  if (a.status === "failed") return <p tabIndex={-1} className="select-text text-sm text-err">{a.result?.message ?? `Failed (HTTP ${a.result?.status ?? "?"})`}</p>;
  return null;
}

function ApprovalCard({ a, now, highlight }: { a: Approval; now: number; highlight: boolean }) {
  const decide = useDecideApproval();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const pending = a.status === "pending";
  const risky = RISKY_ACTIONS.test(a.action);

  const run = async (decision: "approve" | "deny") => {
    setBusy(decision);
    try {
      const r = await decide.mutateAsync({ id: a.id, decision });
      if (decision === "deny") toast("Denied", { tone: "ok" });
      else if (r.status === "executed") toast("Approved and started", { tone: "ok" });
      else toast("Approved, but it failed", { tone: "error", detail: r.result?.message });
    } catch (e) {
      toast(decision === "approve" ? "Could not approve" : "Could not deny", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const st = STATUS[a.status];
  return (
    <Card className={cx(highlight && "ring-2 ring-accent")}>
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-15 font-medium leading-snug">{sentence(a.summary)}</p>
            <p className="mt-0.5 text-13 text-fg-2">
              Agent “{a.tokenName}” · {formatRelative(a.createdAt, now)}
              {pending && <> · <span className="num">{timeLeft(a.expiresAt - now)}</span></>}
            </p>
          </div>
          <StatusBadge tone={st.tone} label={st.label} className="shrink-0" />
        </div>
        <p tabIndex={-1} className="select-text font-mono text-xs break-all text-fg-2">
          {a.method} {a.path}
          {a.paramKeys.length > 0 && <span className="text-fg-3"> ({a.paramKeys.join(", ")})</span>}
        </p>
        <Result a={a} />
        {pending && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            <Button variant="danger-soft" icon={<X size={18} aria-hidden />} loading={busy === "deny"} disabled={busy !== null} onClick={() => void run("deny")}>
              Deny
            </Button>
            <Button
              variant="primary"
              icon={<Check size={18} aria-hidden />}
              loading={busy === "approve"}
              disabled={busy !== null}
              onClick={() => (risky ? setConfirming(true) : void run("approve"))}
            >
              Approve
            </Button>
          </div>
        )}
      </div>
      <ConfirmSheet
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Approve this request?"
        subject={sentence(a.summary)}
        subjectDetail={`Agent “${a.tokenName}” · ${a.hostName}`}
        message="The server runs exactly this request, once, now. The server's guards still apply."
        confirmLabel="Approve"
        onConfirm={() => run("approve")}
      />
    </Card>
  );
}

export default function Approvals() {
  const q = useApprovals();
  const now = useNow(5000);
  const [params] = useSearchParams();
  const focus = params.get("id");
  const list = q.data?.approvals ?? [];
  const waiting = list.filter((a) => a.status === "pending" || a.status === "approved");
  const done = list.filter((a) => a.status !== "pending" && a.status !== "approved").slice(0, 50);

  return (
    <Page title="Approvals" subtitle={q.data ? (q.data.pending ? `${q.data.pending} waiting` : "Nothing waiting") : undefined} back="/settings" inSidebar>
      {!q.data && q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        <Card pad="none">
          <SkeletonRows count={3} />
        </Card>
      ) : (
        <>
          <Section title="Waiting for you">
            {waiting.length ? (
              <div className="space-y-3">
                {waiting.map((a) => (
                  <ApprovalCard key={a.id} a={a} now={now} highlight={a.id === focus} />
                ))}
              </div>
            ) : (
              <EmptyState
                icon={<Hand size={22} />}
                title="Nothing to approve"
                description="When an agent token asks for an action that needs your approval, it shows here and you get a push notification."
              />
            )}
          </Section>
          {done.length > 0 && (
            <Section title="Recent">
              <div className="space-y-3">
                {done.map((a) => (
                  <ApprovalCard key={a.id} a={a} now={now} highlight={a.id === focus} />
                ))}
              </div>
            </Section>
          )}
        </>
      )}
    </Page>
  );
}
