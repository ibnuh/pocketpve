import { lazy, Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { SquareTerminal } from "lucide-react";
import { useParams, useSearchParams } from "react-router";
import { ConsoleFrame, ConsoleSwitchProvider } from "../components/console/ConsoleFrame.tsx";
import { Button, EmptyState, Page } from "../components/ui/index.ts";
import { GUEST_KIND, guestName } from "../lib/guests.ts";
import { nodeQuery } from "../lib/cluster.ts";
import { useSelectedNode } from "../lib/cluster-queries.ts";
import { forgetCt } from "../lib/ct-updates.ts";
import { qk, queryClient, useGuest, useGuests, useSession } from "../lib/queries.ts";
import { disarmUpgrade, upgradeArmed } from "../lib/upgrade.ts";

// xterm.js and noVNC are heavy: each view is its own lazy chunk, loaded only here.
const TerminalView = lazy(() => import("../components/console/TerminalView.tsx"));
const VncView = import.meta.env.VITE_DEMO
  ? lazy(() => import("../demo/ui.tsx").then((m) => ({ default: m.VncPlaceholder })))
  : lazy(() => import("../components/console/VncView.tsx"));

type Kind = "node" | "upgrade" | "ct-upgrade" | "lxc" | "qemu";
const isKind = (v: string | undefined): v is Kind => v === "node" || v === "upgrade" || v === "ct-upgrade" || v === "lxc" || v === "qemu";
const UPDATES = "/node?tab=updates";

/** After an upgrade: the package list, the versions and the reboot check are all out of date. */
function afterUpgrade() {
  void queryClient.invalidateQueries({ queryKey: ["pve"] });
  void queryClient.invalidateQueries({ queryKey: qk.rebootRequired });
}

/** Forgets what was read before the update, also when the screen is left while it runs. */
function ForgetOnLeave({ vmid }: { vmid: number }) {
  useEffect(() => () => forgetCt(vmid), [vmid]);
  return null;
}

function Problem({ title, description, back }: { title: string; description: ReactNode; back: string }) {
  return (
    <Page back={back} title="Console" fill>
      <div className="flex h-full items-center justify-center">
        <EmptyState icon={<SquareTerminal size={22} aria-hidden />} title={title} description={description} action={<Button to={back}>Back</Button>} />
      </div>
    </Page>
  );
}

/** `/console/:kind/:vmid?`: node shell, node upgrade (`/console/upgrade`, only right after its
 *  confirmation), a container's update (`/console/ct-upgrade/:vmid`, the same), container console, VM serial (`?mode=serial`) or VM display (`?mode=vnc`,
 *  the default for VMs). Full screen: the shell hides the tab bar. */
export default function ConsolePage() {
  const { kind, vmid: vmidParam } = useParams();
  const [search] = useSearchParams();
  const me = useSession();
  const vmid = vmidParam && /^\d{1,9}$/.test(vmidParam) ? Number(vmidParam) : undefined;
  const nodeLevel = kind === "node" || kind === "upgrade";
  const ctUpgrade = kind === "ct-upgrade";
  const guest = useGuest(nodeLevel ? undefined : ctUpgrade ? "lxc" : kind, vmid);
  const guestsLoaded = !!useGuests().data;
  // A guest's console goes to the node it runs on; the node shell to `?node=` (clusters) or
  // the local node. The upgrade terminal only ever runs on the local node (the server refuses others).
  const picked = useSelectedNode(kind === "node" ? search.get("node") : undefined);
  const node = nodeLevel ? picked.node : guest?.node;
  // Read once per visit; the confirmation is then used up (see lib/upgrade.ts).
  const [armed] = useState(() => (kind === "upgrade" && upgradeArmed()) || (ctUpgrade && upgradeArmed(Date.now(), `ct:${vmid}`)));
  useEffect(() => {
    if (armed) disarmUpgrade();
  }, [armed]);

  if (!isKind(kind) || (!nodeLevel && vmid === undefined) || (nodeLevel && vmidParam !== undefined)) {
    return <Problem title="Unknown console" description="This link does not point to a node, container or VM console." back="/" />;
  }
  // A container's update goes back to where it was started from.
  const ctBack = search.get("from") === "node" ? UPDATES : `/guests/lxc/${vmid}`;
  const backTo = ctUpgrade
    ? ctBack
    : kind === "upgrade"
      ? UPDATES
      : kind === "node"
        ? `/node${nodeQuery(picked.node, picked.local)}`
        : `/guests/${kind}/${vmid}`;
  if (me?.readOnly) {
    return (
      <Problem
        title="Consoles are disabled"
        description="The server runs in read-only mode (READ_ONLY=1). A shell is not read-only, so consoles are refused."
        back={backTo}
      />
    );
  }

  if (kind === "upgrade" && me && !me.features.upgrade) {
    return (
      <Problem
        title="Upgrading needs SSH"
        description={<>PocketPVE runs the upgrade over SSH (SSH_TARGET). Without it, open the node shell, log in and run <span tabIndex={-1} className="select-text font-mono">apt dist-upgrade</span>.</>}
        back={backTo}
      />
    );
  }
  if (ctUpgrade && me && !me.features.upgrade) {
    return <Problem title="Updating needs SSH" description="PocketPVE runs the update over SSH (SSH_TARGET, and python3 on the PocketPVE machine)." back={backTo} />;
  }
  if (ctUpgrade && !armed) {
    return (
      <Problem
        title="Start the update from Updates"
        description="The update only starts right after you confirm it, so a reload or an old link never runs it again."
        back={backTo}
      />
    );
  }
  if (kind === "upgrade" && !armed) {
    return (
      <Problem
        title="Start the upgrade from Updates"
        description="The upgrade only starts right after you confirm it on the Updates tab, so a reload or an old link never runs it again."
        back={backTo}
      />
    );
  }

  const mode: "term" | "vnc" = kind === "qemu" && search.get("mode") !== "serial" ? "vnc" : "term";
  const short =
    kind === "upgrade" || ctUpgrade
      ? "apt-get dist-upgrade"
      : kind === "node"
        ? me?.features.nodeShell === "ssh" && !picked.isLocal
          ? "node shell · login prompt"
          : "node shell"
        : `${GUEST_KIND[kind].short} ${vmid}`;
  const title = ctUpgrade
    ? `Update ${guest ? guestName(guest) : `CT ${vmid}`}`
    : kind === "upgrade"
      ? `Upgrade ${node ?? "node"}`
      : kind === "node"
        ? (node ?? "Node")
        : guest
          ? guestName(guest)
          : short;
  const detail = kind === "qemu" ? `${short} · ${mode === "vnc" ? "display" : "serial"}` : ctUpgrade ? `CT ${vmid} · ${short}` : short;
  const self = `/console/${kind}${vmid !== undefined ? `/${vmid}` : ""}`;
  const allowSwitch = kind !== "upgrade" && !ctUpgrade;
  // The switcher's "node" row is the local node's shell: another node's shell is not it.
  const currentKey = kind === "node" ? (picked.isLocal ? "node" : `node/${node}`) : kind === "upgrade" || ctUpgrade ? kind : `${kind}/${vmid}`;

  const waiting = (
    <ConsoleFrame title={title} detail={detail} state="connecting" backTo={backTo} allowSwitch={allowSwitch} currentKey={currentKey}>
      {() => null}
    </ConsoleFrame>
  );
  // The node name comes from the session, the URL or the guest's row in the resources poll.
  if (!nodeLevel && guestsLoaded && !guest) {
    return <Problem title="No such guest" description={`${short} is not on this host.`} back="/guests" />;
  }
  if (!node) return waiting;

  return (
    <ConsoleSwitchProvider allowSwitch={allowSwitch} currentKey={currentKey}>
      <Suspense fallback={waiting}>
        {ctUpgrade && vmid !== undefined && <ForgetOnLeave vmid={vmid} />}
        {mode === "vnc" ? (
          <VncView key={`vnc-${vmid}`} node={node} vmid={vmid ?? 0} title={title} detail={detail} backTo={backTo} serialPath={`${self}?mode=serial`} />
        ) : (
          <TerminalView
            key={`${kind}-${vmid ?? ""}`}
            target={{ kind, node, vmid }}
            title={title}
            detail={detail}
            backTo={backTo}
            allowSwitch={allowSwitch}
            currentKey={currentKey}
            vncPath={kind === "qemu" ? `${self}?mode=vnc` : undefined}
            oneShot={
              kind === "upgrade"
                ? { endedTitle: "Upgrade ended", doneLabel: "Back to updates", doneTo: UPDATES, onEnd: afterUpgrade }
                : ctUpgrade
                  ? { endedTitle: "Update ended", doneLabel: ctBack === UPDATES ? "Back to updates" : "Back to the container", doneTo: ctBack, onEnd: () => forgetCt(vmid ?? 0) }
                  : undefined
            }
          />
        )}
      </Suspense>
    </ConsoleSwitchProvider>
  );
}
