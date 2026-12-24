import { ArrowRightLeft, Copy, FileText, Pause, Play, Power, RotateCw, Shield, Square, SquareTerminal, Zap } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { pve } from "../lib/api.ts";
import { formatUptime } from "../lib/format.ts";
import { guestApi, useGuestStatus } from "../lib/guest-queries.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, guestPath, isRunning, runPowerAction } from "../lib/guests.ts";
import type { PowerAction } from "../lib/guests.ts";
import type { GuestResource } from "../lib/pve-types.ts";
import { mutationBlock, useNodeOffline, useSession } from "../lib/queries.ts";
import { runTask } from "../lib/tasks.ts";
import { FavouriteSheetAction } from "./FavouriteStar.tsx";
import { CloneSheet } from "./guest/CloneSheet.tsx";
import { MigrateSheet } from "./cluster/MigrateSheet.tsx";
import { useIsCluster } from "../lib/cluster-queries.ts";
import { BottomSheet, ConfirmSheet, Gap, SheetAction, StatusBadge } from "./ui/index.ts";

type SheetPowerAction = PowerAction | "suspend" | "resume" | "reset";

interface SheetPowerDef {
  action: SheetPowerAction;
  label: string;
  description: string;
  icon: ReactNode;
  confirm?: string;
  danger: boolean;
}

const sharedConfirm = (a: PowerAction) => POWER_ACTIONS.find((d) => d.action === a)?.confirm;

const SHEET_ACTIONS: Record<SheetPowerAction, SheetPowerDef> = {
  start: {
    action: "start",
    label: "Start",
    description: "Boot the guest",
    icon: <Play size={18} aria-hidden />,
    danger: false,
  },
  resume: {
    action: "resume",
    label: "Resume",
    description: "Continue the paused VM",
    icon: <Play size={18} aria-hidden />,
    danger: false,
  },
  shutdown: {
    action: "shutdown",
    label: "Shutdown",
    description: "Ask the guest OS to power off cleanly",
    icon: <Power size={18} aria-hidden />,
    confirm: sharedConfirm("shutdown"),
    danger: false,
  },
  reboot: {
    action: "reboot",
    label: "Reboot",
    description: "Clean shutdown, then start again",
    icon: <RotateCw size={18} aria-hidden />,
    confirm: sharedConfirm("reboot"),
    danger: true,
  },
  suspend: {
    action: "suspend",
    label: "Pause",
    description: "Freeze the VM in memory until you resume it",
    icon: <Pause size={18} aria-hidden />,
    confirm: "The VM is frozen in memory: it stops responding until you resume it. Nothing is lost.",
    danger: false,
  },
  reset: {
    action: "reset",
    label: "Reset",
    description: "Hard restart without shutting down, may lose data",
    icon: <Zap size={18} aria-hidden />,
    confirm: "This is like pressing the reset button: the VM restarts immediately without shutting down and unsaved data may be lost.",
    danger: true,
  },
  stop: {
    action: "stop",
    label: "Stop",
    description: "Hard power off, may lose data",
    icon: <Square size={18} aria-hidden />,
    confirm: sharedConfirm("stop"),
    danger: true,
  },
};

function fireAction(g: GuestResource, action: SheetPowerAction): Promise<unknown> {
  if (action === "start" || action === "shutdown" || action === "reboot" || action === "stop") {
    return runPowerAction(g, action);
  }
  return runTask(`${SHEET_ACTIONS[action].label} ${guestName(g)}`, () => pve.post<string>(guestApi(g, "status", action)));
}

export interface GuestActionSheetProps {
  /** The guest to act on; undefined closes the sheet. Pass the LIVE object from
   *  useGuests() so the offered actions follow the current status. */
  guest: GuestResource | undefined;
  onClose: () => void;
  /** Hide the "Open details" entry (when already on the detail page). */
  hideDetails?: boolean;
}

/** Quick power actions for one guest. Start and Resume fire immediately; Shutdown, Reboot,
 *  Pause, Reset, and Stop ask for confirmation first. Protected guests and read-only servers
 *  disable everything with the reason spelled out. Reuse this on the guest detail page. */
export function GuestActionSheet({ guest, onClose, hideDetails }: GuestActionSheetProps) {
  const me = useSession();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<{ guest: GuestResource; def: SheetPowerDef } | undefined>();
  const [clone, setClone] = useState<GuestResource | undefined>();
  const cluster = useIsCluster();
  const [migrate, setMigrate] = useState<GuestResource | undefined>();
  // Query live QEMU status while open so paused VMs offer Resume instead of Pause.
  const offline = useNodeOffline((guest ?? undefined)?.node);
  const qemuRef = guest?.type === "qemu" && (isRunning(guest) || guest.status === "paused")
    ? { node: guest.node, type: guest.type, vmid: guest.vmid }
    : undefined;
  const liveStatus = useGuestStatus(qemuRef).data;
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
  const paused = g.type === "qemu" && (liveStatus?.qmpstatus === "paused" || g.status === "paused");
  const running = isRunning(g) || paused;
  const actions: SheetPowerDef[] = g.template || offline
    ? []
    : !running
      ? [SHEET_ACTIONS.start]
      : g.type === "qemu"
        ? [
            ...(paused ? [SHEET_ACTIONS.resume] : []),
            SHEET_ACTIONS.shutdown,
            SHEET_ACTIONS.reboot,
            ...(!paused ? [SHEET_ACTIONS.suspend] : []),
            SHEET_ACTIONS.reset,
            SHEET_ACTIONS.stop,
          ]
        : [SHEET_ACTIONS.shutdown, SHEET_ACTIONS.reboot, SHEET_ACTIONS.stop];

  const pick = (def: SheetPowerDef) => {
    onClose();
    if (def.confirm) setConfirm({ guest: g, def });
    else void fireAction(g, def.action);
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
            {isRunning(g) && g.uptime ? <><Gap />up {formatUptime(g.uptime)}</> : null}
          </span>
        }
      >
        <div className="flex flex-wrap items-center gap-2 px-gutter pb-2">
          {g.template ? (
            <StatusBadge tone="accent" label="Template" />
          ) : (
            <StatusBadge status={paused ? "paused" : (g.status ?? "unknown")} />
          )}
          {isProtected && <StatusBadge tone="accent" label="protected" />}
          {g.lock && <StatusBadge tone="warn" label={`locked: ${g.lock}`} />}
        </div>
        {offline && <p className="px-gutter pb-2 text-13 text-fg-2">{g.node} is offline.</p>}
        {block && !offline && (
          <p className="mx-gutter mb-2 flex gap-2 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
            <Shield size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{block}</span>
          </p>
        )}
        {actions.length > 0 && (
          <>
            <div role="group" aria-label="Power">
              {actions.map((def) => (
                <SheetAction
                  key={def.action}
                  icon={def.icon}
                  label={def.label}
                  description={def.description}
                  tone={def.action === "stop" || def.action === "reset" ? "danger" : "default"}
                  disabled={!!block}
                  onClick={() => pick(def)}
                />
              ))}
            </div>
            <div className="mx-gutter my-1 border-t border-line" />
          </>
        )}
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
        {!offline && (
          <>
            <SheetAction
              icon={<SquareTerminal size={18} aria-hidden />}
              label="Console"
              disabled={!!consoleBlock || !running || !!g.template}
              description={consoleBlock ? "Refused in read-only mode" : running ? undefined : "The guest is not running"}
              onClick={() => {
                onClose();
                void navigate(`/console/${g.type}/${g.vmid}${g.type === "qemu" ? "?mode=vnc" : ""}`);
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
          </>
        )}
        {!g.template && <FavouriteSheetAction guest={g} onDone={onClose} />}
      </BottomSheet>
      <CloneSheet guest={clone} onClose={() => setClone(undefined)} />
      <MigrateSheet guest={migrate} onClose={() => setMigrate(undefined)} />

      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => fireAction(c.guest, c.def.action)}
          title={`${c.def.label} this guest?`}
          subject={guestName(c.guest)}
          subjectDetail={`${GUEST_KIND[c.guest.type].short} ${c.guest.vmid} on ${c.guest.node}`}
          message={c.def.confirm}
          confirmLabel={`${c.def.label} ${GUEST_KIND[c.guest.type].short} ${c.guest.vmid}`}
          tone={c.def.danger ? "danger" : "default"}
          blocked={mutationBlock(me, c.guest.vmid)}
        />
      )}
    </>
  );
}
