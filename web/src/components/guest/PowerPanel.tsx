import { Ellipsis, Monitor, Pause, Play, Power, RotateCw, Square, SquareTerminal, Zap } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { GUEST_KIND, POWER_ACTIONS, guestName, isRunning, runPowerAction } from "../../lib/guests.ts";
import type { PowerAction } from "../../lib/guests.ts";
import { useGuestConfig } from "../../lib/guest-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { useStarting } from "../../lib/tasks.ts";
import { BottomSheet, Button, ConfirmSheet, IconButton, Meta, SheetAction, Skeleton } from "../ui/index.ts";
import { Notice } from "./shared.tsx";

/** Power actions of the detail screen: the four shared ones plus the qemu-only extras. */
type Action = PowerAction | "reset" | "suspend" | "resume";

interface ActionDef {
  label: string;
  icon: ReactNode;
  /** Text of the confirmation. The detail screen confirms everything except Start and
   *  Resume: a prominent one-tap button must not take a guest down by accident. */
  confirm?: string;
  danger?: boolean;
}

const sharedConfirm = (a: PowerAction) => POWER_ACTIONS.find((d) => d.action === a)?.confirm;

const ACTIONS: Record<Action, ActionDef> = {
  start: { label: "Start", icon: <Play size={20} aria-hidden /> },
  resume: { label: "Resume", icon: <Play size={20} aria-hidden /> },
  shutdown: {
    label: "Shutdown",
    icon: <Power size={20} aria-hidden />,
    confirm: sharedConfirm("shutdown") ?? "",
  },
  reboot: { label: "Reboot", icon: <RotateCw size={20} aria-hidden />, confirm: sharedConfirm("reboot") ?? "", danger: true },
  stop: { label: "Stop", icon: <Square size={20} aria-hidden />, confirm: sharedConfirm("stop") ?? "", danger: true },
  reset: {
    label: "Reset",
    icon: <Zap size={20} aria-hidden />,
    confirm: "This is like pressing the reset button: the VM restarts immediately without shutting down and unsaved data may be lost.",
    danger: true,
  },
  suspend: {
    label: "Pause",
    icon: <Pause size={20} aria-hidden />,
    confirm: "The VM is frozen in memory: it stops responding until you resume it. Nothing is lost.",
  },
};

function Tile({ def, onClick, disabled }: { def: ActionDef; onClick: () => void; disabled: boolean }) {
  const isStop = def.danger && def.label === "Stop";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "pressable-tile flex h-14 min-w-0 flex-col items-center justify-center gap-0.5 rounded-control border text-13 font-medium transition-[background-color,border-color,transform,opacity] duration-120 disabled:opacity-45",
        isStop
          ? "border-err/25 bg-err-soft/50 text-err hover:bg-err-soft active:bg-err-soft"
          : "pressable border-line bg-surface-2 text-fg",
      )}
    >
      {def.icon}
      <span className="max-w-full truncate px-1">{def.label}</span>
    </button>
  );
}

/** Asks before what needs asking and runs it; `sheet` is the confirmation to draw. */
function usePowerConfirm(g: GuestResource, block: string | undefined) {
  const [confirm, setConfirm] = useState<Action | undefined>();
  const last = useRef<Action>("stop");
  if (confirm) last.current = confirm;
  const c = ACTIONS[confirm ?? last.current];
  const idLabel = `${GUEST_KIND[g.type].short} ${g.vmid}`;
  const ask = (a: Action) => {
    if (ACTIONS[a].confirm) setConfirm(a);
    else void runPowerAction(g, a);
  };
  const sheet = (
    <ConfirmSheet
      open={!!confirm}
      onClose={() => setConfirm(undefined)}
      onConfirm={() => runPowerAction(g, confirm ?? last.current)}
      title={`${c.label} this guest?`}
      subject={guestName(g)}
      subjectDetail={`${idLabel} on ${g.node}`}
      message={c.confirm}
      confirmLabel={`${c.label} ${idLabel}`}
      tone={c.danger ? "danger" : "default"}
      blocked={block}
    />
  );
  return { ask, sheet };
}

/** The `desk:` header's controls: console and power, on every tab. Pause and Reset are in the
 *  "Power actions" menu next to them. */
export function PowerToolbar({ g, gref, paused, block }: { g: GuestResource; gref: GuestRef; paused: boolean; block: string | undefined }) {
  const { ask, sheet } = usePowerConfirm(g, block);
  const config = useGuestConfig(gref);
  const starting = useStarting(g.vmid);
  const running = isRunning(g) || paused;
  // READ_ONLY refuses consoles too (protected guests still get one).
  const consoleBlock = mutationBlock(useSession(), g.vmid, "console");
  const noConsole = consoleBlock ? "The console is not available in read-only mode." : running ? undefined : "The console is available while the guest is running.";
  const off = !!block;
  const why = block ? { title: block } : {};
  // Comes with the configuration: first in the row, so that nothing else moves for it.
  const serial = g.type === "qemu" && config.data?.serial0 !== undefined;
  const button = (a: "shutdown" | "reboot" | "stop", icon: ReactNode) => (
    <Button size="sm" variant={a === "stop" ? "danger-soft" : "secondary"} icon={icon} disabled={off} {...why} onClick={() => ask(a)}>
      {ACTIONS[a].label}
    </Button>
  );
  return (
    <div className="mr-1 flex items-center gap-2">
      {serial && (
        <IconButton
          label="Serial terminal"
          variant="surface"
          className="size-8!"
          disabled={!!noConsole}
          {...(noConsole ? { title: noConsole } : {})}
          to={`/console/qemu/${g.vmid}?mode=serial`}
          icon={<SquareTerminal size={16} aria-hidden />}
        />
      )}
      <Button
        size="sm"
        variant={running && !paused ? "primary" : "secondary"}
        disabled={!!noConsole}
        {...(noConsole ? { title: noConsole } : {})}
        icon={g.type === "qemu" ? <Monitor size={16} aria-hidden /> : <SquareTerminal size={16} aria-hidden />}
        to={g.type === "qemu" ? `/console/qemu/${g.vmid}?mode=vnc` : `/console/lxc/${g.vmid}`}
      >
        Console
      </Button>
      <div role="group" aria-label="Power" className="flex items-center gap-2">
        {!running ? (
          <Button size="sm" variant="primary" icon={<Play size={16} aria-hidden />} loading={starting} disabled={off} {...why} onClick={() => ask("start")}>
            Start
          </Button>
        ) : (
          <>
            {paused && (
              <Button size="sm" variant="primary" icon={<Play size={16} aria-hidden />} disabled={off} {...why} onClick={() => ask("resume")}>
                Resume
              </Button>
            )}
            {button("shutdown", <Power size={16} aria-hidden />)}
            {button("reboot", <RotateCw size={16} aria-hidden />)}
            {button("stop", <Square size={16} aria-hidden />)}
          </>
        )}
      </div>
      {sheet}
    </div>
  );
}

export interface PowerPanelProps {
  g: GuestResource;
  /** qemu: the VM is paused (qmpstatus). */
  paused: boolean;
  /** qemu: the config has a serial port, so a text console exists. */
  hasSerial: boolean;
  /** The configuration is still loading, so how many consoles there are is not known. */
  consoleUnknown: boolean;
  block: string | undefined;
}

/** The thumb-reachable controls at the top of Summary: primary CTA (Console, Start, or Resume), then power controls. */
export function PowerPanel({ g, paused, hasSerial, consoleUnknown, block }: PowerPanelProps) {
  const [more, setMore] = useState(false);
  const confirm = usePowerConfirm(g, block);
  const kind = GUEST_KIND[g.type];
  const idLabel = `${kind.short} ${g.vmid}`;
  const running = isRunning(g) || paused;
  const starting = useStarting(g.vmid);
  const off = !!block;
  // READ_ONLY refuses consoles too (protected guests still get one).
  const consoleBlock = mutationBlock(useSession(), g.vmid, "console");
  const noConsole = !running || !!consoleBlock;
  const consolePrimary = running && !paused;

  const ask = (a: Action) => {
    setMore(false);
    confirm.ask(a);
  };

  const console_ = consoleUnknown ? (
    // As high as the button: drawn full width now, it would jump aside for a serial terminal.
    <Skeleton className={cx("w-full rounded-control", consolePrimary ? "h-13" : "h-touch")} />
  ) : g.type === "qemu" ? (
      <div className={cx("grid gap-2.5", hasSerial ? "grid-cols-2" : "grid-cols-1")}>
        <Button
          variant={consolePrimary ? "primary" : "secondary"}
          size={consolePrimary ? "lg" : "md"}
          full
          disabled={noConsole}
          icon={<Monitor size={18} aria-hidden />}
          to={`/console/qemu/${g.vmid}?mode=vnc`}
        >
          Console
        </Button>
        {hasSerial && (
          <Button
            variant="secondary"
            size={consolePrimary ? "lg" : "md"}
            full
            disabled={noConsole}
            icon={<SquareTerminal size={18} aria-hidden />}
            to={`/console/qemu/${g.vmid}?mode=serial`}
          >
            Serial terminal
          </Button>
        )}
      </div>
    ) : (
      <Button
        variant={consolePrimary ? "primary" : "secondary"}
        size={consolePrimary ? "lg" : "md"}
        full
        disabled={noConsole}
        icon={<SquareTerminal size={18} aria-hidden />}
        to={`/console/lxc/${g.vmid}`}
      >
        Console
      </Button>
    );

  const powerRow = (
    <div role="group" aria-label="Power" className={cx("grid gap-2", g.type === "qemu" ? "grid-cols-4" : "grid-cols-3")}>
      <Tile def={ACTIONS.shutdown} disabled={off} onClick={() => ask("shutdown")} />
      <Tile def={ACTIONS.reboot} disabled={off} onClick={() => ask("reboot")} />
      <Tile def={ACTIONS.stop} disabled={off} onClick={() => ask("stop")} />
      {g.type === "qemu" && (
        <Tile def={{ label: "More", icon: <Ellipsis size={20} aria-hidden /> }} disabled={off} onClick={() => setMore(true)} />
      )}
    </div>
  );

  return (
    <div className="space-y-2.5">
      {block && <Notice tone="blocked">{block}</Notice>}
      {!running ? (
        <>
          <Button variant="primary" size="lg" full disabled={off} loading={starting} icon={ACTIONS.start.icon} onClick={() => ask("start")}>
            {starting ? "Starting…" : "Start"}
          </Button>
          {console_}
        </>
      ) : paused ? (
        <>
          <Button variant="primary" size="lg" full disabled={off} icon={ACTIONS.resume.icon} onClick={() => ask("resume")}>
            Resume
          </Button>
          {console_}
          {powerRow}
        </>
      ) : (
        <>
          {console_}
          {powerRow}
        </>
      )}
      {consoleBlock ? (
        <p className="px-1 text-xs text-fg-3">The console is not available in read-only mode.</p>
      ) : (
        !running && <p className="px-1 text-xs text-fg-3">The console is available while the guest is running.</p>
      )}

      <BottomSheet pad="none" open={more} onClose={() => setMore(false)} title="More power actions" subtitle={<Meta items={[guestName(g), idLabel]} />}>
        {paused ? (
          <SheetAction icon={<Play size={18} aria-hidden />} label="Resume" onClick={() => ask("resume")} />
        ) : (
          <SheetAction
            icon={<Pause size={18} aria-hidden />}
            label="Pause"
            description="Freeze the VM in memory until you resume it"
            onClick={() => ask("suspend")}
          />
        )}
        <SheetAction
          icon={<Zap size={18} aria-hidden />}
          label="Reset"
          description="Hard restart without shutting down, may lose data"
          tone="danger"
          onClick={() => ask("reset")}
        />
      </BottomSheet>

      {confirm.sheet}
    </div>
  );
}
