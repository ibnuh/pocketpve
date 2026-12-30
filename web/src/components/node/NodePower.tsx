import { Ellipsis, Power, RotateCw, SquareTerminal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { pve, pvePath } from "../../lib/api.ts";
import { nodeQuery } from "../../lib/cluster.ts";
import { useLocalNode } from "../../lib/cluster-queries.ts";
import { cx } from "../../lib/cx.ts";
import { isRunning } from "../../lib/guests.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Card, ConfirmSheet, IconButton, Section, SheetAction } from "../ui/index.ts";
import { useUrlParam } from "./url.ts";

type PowerCommand = "reboot" | "shutdown";

/** The confirm of a reboot or shutdown of the whole node. */
function PowerConfirm({ node, isLocal, cmd, onClose }: { node: string; isLocal: boolean; cmd: PowerCommand | undefined; onClose: () => void }) {
  const me = useSession();
  const all = useGuests().data;
  const guests = useMemo(() => all?.filter((g) => g.node === node), [all, node]);
  const [last, setLast] = useState<PowerCommand>("reboot");
  if (cmd && cmd !== last) setLast(cmd);
  const block = mutationBlock(me);
  const running = (guests ?? []).filter(isRunning);
  const vms = running.filter((g) => g.type === "qemu").length;
  const cts = running.length - vms;
  const shown = cmd ?? last;
  const reboot = shown === "reboot";
  return (
    <ConfirmSheet
      open={cmd !== undefined}
      onClose={onClose}
      onConfirm={() =>
        runTask(reboot ? `Reboot ${node}` : `Shut down ${node}`, () => pve.post(pvePath("nodes", node, "status"), { command: shown }))
      }
      title={reboot ? "Reboot the whole node?" : "Shut down the whole node?"}
      subject={node}
      subjectDetail={
        guests
          ? `${running.length} running ${running.length === 1 ? "guest" : "guests"} (${vms} ${vms === 1 ? "VM" : "VMs"}, ${cts} ${cts === 1 ? "CT" : "CTs"})`
          : "Proxmox VE host"
      }
      message={
        <>
          {guests ? (
            <>
              All <span className="num font-semibold text-fg">{running.length}</span> running guests are shut down first.{" "}
            </>
          ) : (
            "Every running guest is shut down first. "
          )}
          {isLocal ? "PocketPVE itself runs in a VM on this host, so this app goes offline too. " : ""}
          {reboot
            ? "Guests set to start at boot come back when the node is up again; that takes a few minutes."
            : "Nothing comes back by itself: someone has to press the power button on the machine."}
        </>
      }
      confirmLabel={reboot ? `Reboot ${node}` : `Shut down ${node}`}
      typeToConfirm={node}
      {...(block ? { blocked: block } : {})}
    />
  );
}

/** "Reboot node…" in a reboot-required banner links to `?power=reboot`. */
function useRebootAsked(ask: () => void) {
  const [asked, clearAsked] = useUrlParam<"" | "reboot">("power", "", ["reboot"]);
  useEffect(() => {
    if (asked !== "reboot") return;
    clearAsked("");
    ask();
  }, [asked, clearAsked]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The Power card of the Overview tab, below `desk:`. */
export function PowerSection({ node, isLocal }: { node: string; isLocal: boolean }) {
  const me = useSession();
  const local = useLocalNode();
  const [cmd, setCmd] = useState<PowerCommand | undefined>();
  const block = mutationBlock(me);
  const ref = useRef<HTMLDivElement>(null);
  useRebootAsked(() => {
    ref.current?.scrollIntoView({ block: "center" });
    setCmd("reboot");
  });

  return (
    <div ref={ref}>
      <Section title="Power">
        <Card>
          <Button full variant="secondary" to={`/console/node${nodeQuery(node, local)}`} icon={<SquareTerminal size={18} aria-hidden />}>
            Open node shell
          </Button>
          {!isLocal && me?.features.nodeShell === "ssh" && (
            <p className="mt-2 text-13 leading-snug text-fg-3">
              The root shell over SSH only reaches {local ?? "the node behind SSH_TARGET"}. Here the shell is PVE&apos;s terminal, which opens at a{" "}
              <span className="font-mono">login:</span> prompt.
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Button variant="danger-soft" full disabled={!!block} icon={<RotateCw size={18} aria-hidden />} onClick={() => setCmd("reboot")}>
              Reboot
            </Button>
            <Button variant="danger-soft" full disabled={!!block} icon={<Power size={18} aria-hidden />} onClick={() => setCmd("shutdown")}>
              Shut down
            </Button>
          </div>
          <p className={cx("mt-3 text-13 leading-snug", block ? "text-warn" : "text-fg-3")}>
            {block ?? "Rebooting or shutting down the node stops every guest on it, including the one this app runs in."}
          </p>
        </Card>
        <PowerConfirm node={node} isLocal={isLocal} cmd={cmd} onClose={() => setCmd(undefined)} />
      </Section>
    </div>
  );
}

/** The node's shell and power menu in the page header at `desk:`, on every tab. */
export function NodeHeaderActions({ node, isLocal }: { node: string; isLocal: boolean }) {
  const me = useSession();
  const local = useLocalNode();
  const [menu, setMenu] = useState(false);
  const [cmd, setCmd] = useState<PowerCommand | undefined>();
  const block = mutationBlock(me);
  useRebootAsked(() => setCmd("reboot"));
  const pick = (c: PowerCommand) => {
    setMenu(false);
    setCmd(c);
  };
  return (
    <div className="flex items-center gap-1">
      <Button size="sm" to={`/console/node${nodeQuery(node, local)}`} icon={<SquareTerminal size={16} aria-hidden />}>
        Open node shell
      </Button>
      <IconButton label="Node power actions" icon={<Ellipsis size={20} />} aria-haspopup="dialog" onClick={() => setMenu(true)} />
      <BottomSheet pad="none" desktopMode="menu" open={menu} onClose={() => setMenu(false)} title={node}>
        <SheetAction
          icon={<RotateCw size={18} aria-hidden />}
          label="Reboot"
          tone="danger"
          description={block ?? "Stops every guest on the node first"}
          disabled={!!block}
          onClick={() => pick("reboot")}
        />
        <SheetAction
          icon={<Power size={18} aria-hidden />}
          label="Shut down"
          tone="danger"
          description={block ?? "Stops every guest on the node first"}
          disabled={!!block}
          onClick={() => pick("shutdown")}
        />
      </BottomSheet>
      <PowerConfirm node={node} isLocal={isLocal} cmd={cmd} onClose={() => setCmd(undefined)} />
    </div>
  );
}
