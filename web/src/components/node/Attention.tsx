/** "Needs attention" on the Overview: a pending reboot, guests no backup job covers and
 *  certificates about to expire, held above the rest of the tab. */
import { ArchiveX, ShieldAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { isSkipped } from "../../../../server/src/backup-skips.ts";
import { useBackupSkips } from "../../lib/backups.ts";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { nodeQuery } from "../../lib/cluster.ts";
import { GUEST_KIND } from "../../lib/guests.ts";
import { useNow } from "../../lib/hooks.ts";
import { certCommonName, daysUntil, useCertificates, useNotBackedUp } from "../../lib/node-queries.ts";
import { useRebootRequired } from "../../lib/queries.ts";
import { DismissSheet, type DismissGuest } from "../backup/DismissSheet.tsx";
import { After, Button, Card, ListRow, Meta, Section, Skeleton } from "../ui/index.ts";
import { recallHeight, rememberHeight, useSettled } from "./layout-memory.ts";
import { RebootBanner } from "./RebootBanner.tsx";

/** Longest the screen waits for "Needs attention": the reboot check goes over SSH. */
const ATTENTION_MS = 1500;

/** What `Attention` will say. It stands above everything else, so the answers are shown all at
 *  once and, the first time, what follows waits for them. */
function useAttention(node: string, isLocal: boolean) {
  const missing = useNotBackedUp();
  const skips = useBackupSkips();
  const certs = useCertificates(node);
  const now = useNow(60_000);
  const expiring = (certs.data ?? [])
    .map((c) => ({ c, days: daysUntil(c.notafter, now) }))
    .filter((x) => x.days !== undefined && x.days < 30 && x.c.filename !== "pve-root-ca.pem");
  const guests = (missing.data ?? []).filter((g) => !isSkipped(skips.data?.guests ?? [], g));
  const local = useLocalNode();
  // The reboot check runs on the node behind SSH_TARGET (or PVE_URL): it says nothing about others.
  const { data: rebootQ, isPending: rebootPending } = useRebootRequired();
  const reboot = isLocal ? rebootQ : undefined;
  const pending = missing.isPending || skips.isPending || certs.isPending || (isLocal && rebootPending);
  return { guests, expiring, reboot, local, settled: useSettled(!pending, ATTENTION_MS) };
}

function Attention({ node, data: { guests, expiring, reboot, local } }: { node: string; data: ReturnType<typeof useAttention> }) {
  const [dismiss, setDismiss] = useState(false);
  const hasExpiredCert = expiring.some(({ days }) => days !== undefined && days < 0);
  if (guests.length === 0 && expiring.length === 0 && !reboot?.required) return null;
  return (
    <Section title="Needs attention">
      {reboot?.required && (
        <Card tone="warn" className="mb-3">
          <RebootBanner status={reboot} />
        </Card>
      )}
      {guests.length > 0 && (
        <Card pad="none" tone="warn" className="mb-3">
          <div className="flex items-start gap-3 bg-warn-soft px-gutter py-3 text-warn">
            <ArchiveX size={18} className="mt-0.5 shrink-0" aria-hidden />
            <div className="min-w-0">
              <div className="text-15 font-semibold">
                <span className="num">{guests.length}</span> {guests.length === 1 ? "guest is" : "guests are"} not in any backup job
              </div>
              <div className="text-13 leading-snug">
                No scheduled backup covers them. Add them to a job, or dismiss those that need none.{" "}
                <Link to="/backups?tab=coverage&show=nojob" className="font-medium underline">
                  Backup coverage
                </Link>
              </div>
              <Button size="sm" className="mt-2.5" onClick={() => setDismiss(true)}>
                Dismiss
              </Button>
            </div>
          </div>
          {guests.map((g) => {
            const type = g.type === "qemu" ? ("qemu" as const) : g.type === "lxc" ? ("lxc" as const) : undefined;
            return (
              <ListRow
                key={g.vmid}
                title={g.name ?? `Guest ${g.vmid}`}
                subtitle={<span className="num">{type ? GUEST_KIND[type].short : "Guest"} {g.vmid}</span>}
                {...(type ? { to: `/guests/${type}/${g.vmid}`, chevron: true } : {})}
              />
            );
          })}
        </Card>
      )}
      {dismiss && (
        <DismissSheet guests={guests.filter((g): g is DismissGuest => g.type === "qemu" || g.type === "lxc")} onClose={() => setDismiss(false)} />
      )}
      {expiring.length > 0 && (
        <Card pad="none" tone={hasExpiredCert ? "err" : "warn"}>
          {expiring.map(({ c, days }) => (
            <ListRow
              key={c.filename ?? c.fingerprint}
              to={`/node?tab=network${nodeQuery(node, local, "&")}`}
              chevron
              leading={<ShieldAlert size={18} className={days !== undefined && days < 0 ? "text-err" : "text-warn"} aria-hidden />}
              title={days !== undefined && days < 0 ? "Certificate has expired" : `Certificate expires in ${days} days`}
              subtitle={<Meta items={[c.filename ?? "certificate", certCommonName(c.subject) ?? ""]} />}
            />
          ))}
        </Card>
      )}
    </Section>
  );
}

/** `Attention` and everything under it. A height remembered from the last visit holds its place
 *  while it loads; without one, what is below is not drawn until it is known. */
export function AttentionAbove({ node, isLocal, children }: { node: string; isLocal: boolean; children: ReactNode }) {
  const data = useAttention(node, isLocal);
  const name = isLocal ? "attention" : "attention-other";
  const [height] = useState(() => recallHeight(name));
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A section's margin stays inside a flow-root box, so it is measured with it.
    if (data.settled && box.current) rememberHeight(name, box.current.offsetHeight);
  });
  return (
    <>
      <div ref={box} className="flow-root">
        {data.settled ? (
          <Attention node={node} data={data} />
        ) : height ? (
          <div aria-hidden style={{ height }}>
            <Skeleton className="h-[calc(100%-1.25rem)] rounded-card" />
          </div>
        ) : null}
      </div>
      <After ready={data.settled || height !== undefined}>{children}</After>
    </>
  );
}
