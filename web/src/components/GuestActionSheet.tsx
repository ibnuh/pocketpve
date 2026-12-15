import { ArrowRightLeft, Copy, FileText, Play, Power, RotateCw, Shield, Square, SquareTerminal } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { formatUptime } from "../lib/format.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, guestPath, isRunning, runPowerAction } from "../lib/guests.ts";
import type { PowerAction, PowerActionDef } from "../lib/guests.ts";
import type { GuestResource } from "../lib/pve-types.ts";
import { mutationBlock, useSession } from "../lib/queries.ts";
import { FavouriteSheetAction } from "./FavouriteStar.tsx";
import { CloneSheet } from "./guest/CloneSheet.tsx";
import { MigrateSheet } from "./cluster/MigrateSheet.tsx";
import { useIsCluster } from "../lib/cluster-queries.ts";
import { BottomSheet, ConfirmSheet, SheetAction, StatusBadge } from "./ui/index.ts";

const ICONS: Record<PowerAction, ReactNode> = {
  start: <Play size={18} aria-hidden />,
  shutdown: <Power size={18} aria-hidden />,
  reboot: <RotateCw size={18} aria-hidden />,
  stop: <Square size={18} aria-hidden />,
};
const HINT: Record<PowerAction, string> = {
  start: "Boot the guest",
  shutdown: "Ask the guest OS to power off cleanly",
  reboot: "Clean shutdown, then start again",
  stop: "Hard power off, may lose data",
};

export interface GuestActionSheetProps {
  /** The guest to act on; undefined closes the sheet. Pass the LIVE object from
   *  useGuests() so the offered actions follow the current status. */
  guest: GuestResource | undefined;
  onClose: () => void;
  /** Hide the "Open details" entry (when already on the detail page). */
  hideDetails?: boolean;
}

/** Quick power actions for one guest. Start fires immediately; Shutdown/Reboot/Stop ask
 *  for confirmation first. Protected guests and read-only servers disable everything
 *  with the reason spelled out. Reuse this on the guest detail page. */
export function GuestActionSheet({ guest, onClose, hideDetails }: GuestActionSheetProps) {
  const me = useSession();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<{ guest: GuestResource; def: PowerActionDef } | undefined>();
  const [clone, setClone] = useState<GuestResource | undefined>();
  const cluster = useIsCluster();
  const [migrate, setMigrate] = useState<GuestResource | undefined>();
  // Keep rendering the last guest while the sheet animates out.
  const last = useRef<GuestResource | undefined>(guest);
  if (guest) last.current = guest;
  const g = guest ?? last.current;
  const lastConfirm = useRef(confirm);
  if (confirm) lastConfirm.current = confirm;
  const c = confirm ?? lastConfirm.current;

  if (!g) return <CloneSheet guest={clone} onClose={() => setClone(undefined)} />;
  const kind = GUEST_KIND[g.type];
  const cloneBlock = mutationBlock(me, undefined, "clone-source");
  const block = mutationBlock(me, g.vmid);
  const consoleBlock = mutationBlock(me, g.vmid, "console");
  const isProtected = !!me?.protectedVmids.includes(g.vmid);
  const actions = POWER_ACTIONS.filter((a) => a.when(g));

  const pick = (def: PowerActionDef) => {
    onClose();
    if (def.confirm) setConfirm({ guest: g, def });
    else void runPowerAction(g, def.action);
  };

  return (
    <>
      <BottomSheet
        pad="none"
        open={!!guest}
        onClose={onClose}
        title={guestName(g)}
        subtitle={
          <span className="num">
            {kind.short} {g.vmid} on {g.node}
            {isRunning(g) && g.uptime ? ` · up ${formatUptime(g.uptime)}` : ""}
          </span>
        }
      >
        <div className="flex flex-wrap items-center gap-2 px-gutter pb-2">
          <StatusBadge status={g.status ?? "unknown"} />
          {isProtected && <StatusBadge tone="accent" label="protected" />}
          {g.lock && <StatusBadge tone="warn" label={`locked: ${g.lock}`} />}
        </div>
        {block && (
          <p className="mx-gutter mb-2 flex gap-2 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
            <Shield size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{block}</span>
          </p>
        )}
        <div role="group" aria-label="Power">
          {actions.map((def) => (
            <SheetAction
              key={def.action}
              icon={ICONS[def.action]}
              label={def.label}
              description={HINT[def.action]}
              tone={def.action === "stop" ? "danger" : "default"}
              disabled={!!block}
              onClick={() => pick(def)}
            />
          ))}
        </div>
        <div className="mx-gutter my-1 border-t border-line" />
        {!hideDetails && (
          <SheetAction
            icon={<FileText size={18} aria-hidden />}
            label="Open details"
            onClick={() => {
              onClose();
              void navigate(guestPath(g));
            }}
          />
        )}
        <SheetAction
          icon={<SquareTerminal size={18} aria-hidden />}
          label="Console"
          disabled={!!consoleBlock || !isRunning(g)}
          description={consoleBlock ? "Refused in read-only mode" : isRunning(g) ? undefined : "The guest is not running"}
          onClick={() => {
            onClose();
            void navigate(`/console/${g.type}/${g.vmid}`);
          }}
        />
        <SheetAction
          icon={<Copy size={18} aria-hidden />}
          label="Clone"
          description={cloneBlock ?? (g.template ? "New guest from this template" : "Full copy as a new guest")}
          disabled={!!cloneBlock}
          onClick={() => {
            onClose();
            setClone(g);
          }}
        />
        {cluster && (
          <SheetAction
            icon={<ArrowRightLeft size={18} aria-hidden />}
            label="Migrate"
            description={block ? "Refused for this guest" : "Move it to another node"}
            disabled={!!block}
            onClick={() => {
              onClose();
              setMigrate(g);
            }}
          />
        )}
        {!g.template && <FavouriteSheetAction guest={g} onDone={onClose} />}
      </BottomSheet>
      <CloneSheet guest={clone} onClose={() => setClone(undefined)} />
      <MigrateSheet guest={migrate} onClose={() => setMigrate(undefined)} />

      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => runPowerAction(c.guest, c.def.action)}
          title={`${c.def.label} this guest?`}
          subject={guestName(c.guest)}
          subjectDetail={`${GUEST_KIND[c.guest.type].short} ${c.guest.vmid} on ${c.guest.node}`}
          message={c.def.confirm}
          confirmLabel={`${c.def.label} ${GUEST_KIND[c.guest.type].short} ${c.guest.vmid}`}
          blocked={mutationBlock(me, c.guest.vmid)}
        />
      )}
    </>
  );
}
