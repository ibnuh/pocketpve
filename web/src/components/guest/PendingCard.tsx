import { RotateCw, Undo2 } from "lucide-react";
import { useState } from "react";
import { pve } from "../../lib/api.ts";
import { guestApi } from "../../lib/guest-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, isRunning, runPowerAction } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { runTask } from "../../lib/tasks.ts";
import { Button, Card, ConfirmSheet, Section } from "../ui/index.ts";
import type { PendingChange } from "./parse.ts";
import { describePendingValue } from "./resources.ts";
import { Notice } from "./shared.tsx";

/** "Pending until reboot": changes PVE stored but the running guest has not picked up,
 *  each with a Revert, plus a Reboot that goes through the shared power action flow. */
export function PendingCard({
  g,
  gref,
  pending,
  block,
}: {
  g: GuestResource;
  gref: GuestRef;
  pending: PendingChange[];
  block: string | undefined;
}) {
  const [reverting, setReverting] = useState<string | undefined>();
  const [confirm, setConfirm] = useState(false);
  if (pending.length === 0) return null;
  const name = guestName(g);
  const kind = GUEST_KIND[g.type];
  const running = isRunning(g);

  const revert = async (key: string) => {
    setReverting(key);
    await runTask(`${name}: pending ${key} reverted`, () => pve.put(guestApi(gref, "config"), { revert: key }));
    setReverting(undefined);
  };

  return (
    <Section title={running ? "Pending until reboot" : "Pending changes"}>
      <Card pad="none">
        <ul className="divide-y divide-line">
          {pending.map((p) => {
            const from = describePendingValue(p.key, p.from);
            const to = describePendingValue(p.key, p.to);
            return (
              <li key={p.key} className="flex items-center gap-3 py-2.5 pr-2 pl-gutter">
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-sm font-medium">{p.key}</div>
                  <div tabIndex={-1} className="num mt-0.5 select-text text-13 leading-snug break-all text-fg-2">
                    <span className={from === undefined ? "italic" : "line-through decoration-fg-3"}>{from ?? "unset"}</span>
                    <span aria-label="becomes"> {"→"} </span>
                    <span className={to === undefined ? "text-warn italic" : "font-medium text-fg"}>{to ?? "removed"}</span>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Undo2 size={16} aria-hidden />}
                  loading={reverting === p.key}
                  disabled={!!block || reverting !== undefined}
                  onClick={() => void revert(p.key)}
                  aria-label={`Revert ${p.key}`}
                >
                  Revert
                </Button>
              </li>
            );
          })}
        </ul>
        <div className="border-t border-line px-gutter py-3">
          {running ? (
            <>
              <p className="mb-2.5 text-13 leading-snug text-fg-2">
                The running {kind.long.toLowerCase()} still uses the old values. They take effect after a reboot from Proxmox (a reboot inside the guest
                OS is not enough for a VM).
              </p>
              <Button full icon={<RotateCw size={18} aria-hidden />} disabled={!!block} onClick={() => setConfirm(true)}>
                Reboot to apply
              </Button>
            </>
          ) : (
            <p className="text-13 leading-snug text-fg-2">Applied the next time the guest starts.</p>
          )}
          {block && (
            <Notice tone="blocked" className="mt-2.5">
              {block}
            </Notice>
          )}
        </div>
      </Card>
      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => runPowerAction(g, "reboot")}
        title="Reboot to apply the changes?"
        subject={name}
        subjectDetail={`${kind.short} ${g.vmid} on ${g.node}`}
        message={POWER_ACTIONS.find((a) => a.action === "reboot")?.confirm}
        confirmLabel={`Reboot ${kind.short} ${g.vmid}`}
        blocked={block}
      />
    </Section>
  );
}
