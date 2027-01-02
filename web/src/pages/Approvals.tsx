/**
 * Requests from agent tokens that wait for the owner. Approve runs exactly the stored
 * request, once, on the server; deny drops it. Pending ones first, then the recent decisions.
 */
import { Check, ChevronRight, Hand, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { errorMessage } from "../lib/api.ts";
import { RISKY_ACTIONS, SHOWN_AT_FIRST, VAGUE_ACTIONS, approvalTimeLeft, cardSettler, hasUnseen, approvalTitle, shortened, sortApprovals, spellOut, useApprovals, useDecideApproval, type Approval, type ApprovalStatus } from "../lib/agents.ts";
import { formatRelative } from "../lib/format.ts";
import type { Tone } from "../lib/guests.ts";
import { useNow } from "../lib/hooks.ts";
import { toast } from "../lib/toast.ts";
import { cx } from "../lib/cx.ts";
import { Button, Card, ConfirmSheet, EmptyState, ErrorState, Gap, Meta, Page, Section, SkeletonRows, StatusBadge } from "../components/ui/index.ts";

const STATUS: Record<ApprovalStatus, { tone: Tone; label: string }> = {
  pending: { tone: "warn", label: "waiting" },
  approved: { tone: "accent", label: "running" },
  executed: { tone: "ok", label: "done" },
  failed: { tone: "err", label: "failed" },
  denied: { tone: "off", label: "denied" },
  expired: { tone: "off", label: "timed out" },
  cancelled: { tone: "off", label: "cancelled" },
};

/** How it ended. A task has only started when the request is through: the task itself says how it went. */
const badge = (a: Approval) => (a.status === "executed" && a.result?.upid ? { ...STATUS.executed, label: "started" } : STATUS[a.status]);

const cardId = (id: string) => `approval-${id}`;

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

/** Everything the request sends: the sentence above it cannot name it all. */
function Params({ a, shown, onShow }: { a: Approval; shown: ReadonlySet<string>; onShow: (name: string) => void }) {
  if (!a.params?.length) return null;
  return (
    <dl tabIndex={-1} className="select-text space-y-1 rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs [overflow-wrap:anywhere]">
      {a.params.map((p) => {
        const cut = p.value !== null && p.value.length > SHOWN_AT_FIRST && !shown.has(p.name);
        return (
          <div key={p.name}>
            <dt className="inline text-fg-3">{spellOut(p.name)}: </dt>
            <dd className={cx("inline whitespace-pre-wrap", p.value === null && "text-fg-2")}>
              {p.value === null ? "(a secret, not shown)" : spellOut(cut ? shortened(p.value) : p.value)}
              {cut && (
                <>
                  <span className="text-warn"> … shortened · {p.value!.length.toLocaleString("en-US")} characters in all</span>
                  <button type="button" className="flex min-h-touch items-center font-sans text-sm font-medium text-accent" onClick={() => onShow(p.name)}>
                    Show all
                  </button>
                </>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function ApprovalCard({ a, now, highlight, settling }: { a: Approval; now: number; highlight: boolean; settling?: () => boolean }) {
  const decide = useDecideApproval();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  const show = (name: string) => setShown((s) => new Set(s).add(name));
  const pending = a.status === "pending";
  const unseen = pending && hasUnseen(a.params, shown);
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

  const titleId = useId();
  const st = badge(a);
  // The host has its own line, so a summary that ends with it is cut there.
  const suffix = ` on ${a.hostName}`;
  const what = approvalTitle(a.summary, suffix);
  return (
    <Card id={cardId(a.id)} role="group" aria-labelledby={titleId} className={cx("scroll-mt-20 scroll-mb-24", highlight && "ring-2 ring-accent")}>
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <p id={titleId} className="min-w-0 text-15 font-semibold leading-snug [overflow-wrap:anywhere]">{what}</p>
          {/* The section already says these wait; a badge is for how it ended. */}
          {!pending && <StatusBadge tone={st.tone} label={st.label} className="shrink-0" />}
        </div>
        <div className="text-13 text-fg-2">
          <p>
            On <span className="font-medium text-fg">{a.hostName}</span>
            {pending && <span className="num"><Gap />{approvalTimeLeft(a.expiresAt - now)}</span>}
          </p>
          <p>
            Asked by agent “{a.tokenName}”, {formatRelative(a.createdAt, now)}
          </p>
        </div>
        {pending && <Params a={a} shown={shown} onShow={show} />}
        <details className="group text-xs text-fg-3" open={pending && VAGUE_ACTIONS.test(a.action)}>
          <summary className="-my-2 flex min-h-touch cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
            <ChevronRight size={14} className="shrink-0 group-open:rotate-90" aria-hidden />
            Request details
          </summary>
          <p tabIndex={-1} className="select-text pt-1 font-mono break-all">
            {a.method} {spellOut(a.path)}
          </p>
          {!pending && <Params a={a} shown={shown} onShow={show} />}
        </details>
        <Result a={a} />
        {unseen && <p className="text-13 text-fg-2">Show every shortened value before you approve.</p>}
        {pending && (
          <div className="grid grid-cols-2 gap-2 pt-1 desk:flex desk:justify-end">
            <Button variant="danger-soft" className="desk:min-w-28" icon={<X size={18} aria-hidden />} loading={busy === "deny"} disabled={busy !== null} onClick={() => void run("deny")}>
              Deny
            </Button>
            <Button
              variant="primary"
              className="desk:min-w-28"
              icon={<Check size={18} aria-hidden />}
              loading={busy === "approve"}
              disabled={busy !== null || unseen}
              onClick={() => {
                // A press meant for the card that was here a moment ago does nothing.
                if (settling?.()) return;
                if (risky) setConfirming(true);
                else void run("approve");
              }}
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
        subject={what}
        subjectDetail={<Meta items={[`Agent “${a.tokenName}”`, a.hostName]} />}
        message="The server runs exactly this request, once, now. The server's guards still apply."
        confirmLabel="Approve"
        onConfirm={() => run("approve")}
      />
    </Card>
  );
}

/** Cards side by side at desk, as many as fit. */
const GRID = "space-y-3 desk:grid desk:grid-cols-[repeat(auto-fill,minmax(28rem,1fr))] desk:items-start desk:gap-3 desk:space-y-0";

export default function Approvals() {
  const q = useApprovals();
  const now = useNow(5000);
  const [params] = useSearchParams();
  const focus = params.get("id");
  const list = q.data?.approvals ?? [];
  const { waiting, done } = sortApprovals(list);
  const [settler] = useState(() => cardSettler());
  const places = waiting.map((a) => `${a.id}:${a.status}`);
  // Before the paint, so no press reaches a moved card first.
  useLayoutEffect(() => settler.show(places), [settler, places.join()]);

  // A push opens one request: the newest, so the last of the list and maybe below the screen.
  const { refetch } = q;
  const there = list.some((a) => a.id === focus);
  const [lookedFor, setLookedFor] = useState<string | null>(null);
  useEffect(() => {
    if (focus) void refetch({ cancelRefetch: false }).then((r) => r.isSuccess && setLookedFor(focus));
  }, [focus, refetch]);
  const scrolledTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!focus || !there || scrolledTo.current === focus) return;
    scrolledTo.current = focus;
    document.getElementById(cardId(focus))?.scrollIntoView({ block: "nearest" });
    settler.moved();
  }, [focus, there, settler]);

  return (
    <Page title="Approvals" back="/settings" inSidebar desk>
      {!q.data && q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        <Card pad="none">
          <SkeletonRows count={3} />
        </Card>
      ) : (
        <>
          {focus && !there && lookedFor === focus && (
            <p role="status" className="mb-4 px-1 text-13 text-fg-2">
              That request is no longer here. Requests still waiting when the server restarts are dropped and never run.
            </p>
          )}
          <Section title="Waiting for you">
            {waiting.length ? (
              <div className={GRID}>
                {waiting.map((a) => (
                  <ApprovalCard key={a.id} a={a} now={now} highlight={a.id === focus} settling={settler.settling} />
                ))}
              </div>
            ) : done.length > 0 ? (
              <Card pad="none">
                <EmptyState compact icon={<Hand size={18} aria-hidden />} title="Nothing to approve" />
              </Card>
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
              <div className={GRID}>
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
