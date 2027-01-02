/** What a screen of one host shows while that host gives no answer. */
import { useQueryClient } from "@tanstack/react-query";
import { PowerOff, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { blocksShown, useHostDown } from "../lib/host-down.ts";
import { getHostId } from "../lib/host.ts";
import { hostBriefs, overviewKey, useOverview, type Overview } from "../lib/overview.ts";
import type { HostInfo } from "../lib/pve-types.ts";
import { POLL_MS, qk } from "../lib/queries.ts";
import { switchHost } from "../lib/switch-host.ts";
import { useHostOnline } from "../lib/wake.ts";
import { useHosts } from "./HostSwitcher.tsx";
import { WakeHostButton } from "./WakeHostButton.tsx";
import { Button, Card, ListRow, Page, Section, StatusDot } from "./ui/index.ts";

/** The block: the host, Wake when set up, Retry, and unless `compact` the hosts that answer.
 *  While it shows it asks the host, so it goes by itself. */
export function HostDown({ host, compact }: { host: HostInfo; compact?: boolean }) {
  const client = useQueryClient();
  const { hosts, choose } = useHosts();
  const overview = useOverview({ enabled: hosts.length > 1, interval: POLL_MS, select: hostBriefs }).data;
  const status = useHostOnline(host.id, true, POLL_MS);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    blocksShown.set(blocksShown.get() + 1);
    return () => blocksShown.set(blocksShown.get() - 1);
  }, []);

  useEffect(() => {
    if (!status.data) return;
    for (const queryKey of [["pve"], ["host"], overviewKey]) void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }, [client, status.data, status.dataUpdatedAt]);

  const retry = () => {
    setRetrying(true);
    void Promise.all([status.refetch(), client.refetchQueries({ queryKey: qk.resources }), client.refetchQueries({ queryKey: overviewKey })]).finally(() => setRetrying(false));
  };

  const others = compact ? [] : hosts.filter((h) => h.id !== host.id && overview?.some((o) => o.id === h.id && o.ok));
  return (
    <>
      <Card className="mb-4 space-y-3" data-testid="host-down">
        <div role="status" className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2 text-fg-2">
            <PowerOff size={18} aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-15 font-medium">{host.name} is not answering</p>
            <p className="text-13 leading-snug text-fg-2">{compact ? "What you see is from before it stopped." : "It may be switched off, asleep or off the network."}</p>
          </div>
        </div>
        <WakeHostButton hostId={host.id} full />
        <Button full onClick={retry} loading={retrying} icon={<RotateCw size={16} />}>
          Retry
        </Button>
      </Card>
      {others.length > 0 && (
        <Section title="Other hosts">
          <Card pad="none">
            {others.map((h) => (
              <ListRow key={h.id} leading={<StatusDot tone="ok" status="online" />} title={h.name} chevron onClick={() => choose(h.id)} />
            ))}
          </Card>
        </Section>
      )}
    </>
  );
}

/** A name out of the address bar, as it stands when its percent escapes are broken. */
function decodeName(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The header of a screen of one host, by path; undefined for every other screen. Home draws
 *  its own header and uses HostDown itself. */
export function screenAt(path: string): { title: string; back?: string } | undefined {
  const [section, a, b] = path.split("/").filter(Boolean);
  if (section === "guests") {
    if (!a) return { title: "Guests" };
    if (a === "new") return { title: b === "vm" ? "New virtual machine" : "New container", back: "/guests" };
    return { title: `${a === "qemu" ? "VM" : "CT"} ${b}`, back: "/guests" };
  }
  if (section === "storage") {
    if (!a) return { title: "Storage" };
    return { title: a !== "library" ? decodeName(a) : b === "iso" ? "ISO images" : "CT templates", back: "/storage" };
  }
  if (section === "tasks") return a ? { title: "Task", back: "/tasks" } : { title: "Tasks" };
  if (section === "backups") return { title: "Backups", back: "/storage" };
  if (section === "node") return { title: "Node" };
  return undefined;
}

/** A screen of one host, or the block in its place when there is nothing to show of it. */
export function HostScreen({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const down = useHostDown();
  const screen = screenAt(pathname);
  if (!screen || !down || down.cached) return children;
  return (
    <Page title={screen.title} back={screen.back ?? false}>
      <HostDown host={down.host} />
    </Page>
  );
}

const startOf = ({ hosts }: Overview) => ({ silent: !!hosts[0] && !hosts[0].ok && !!hosts[0].noAnswer, up: hosts.find((h) => h.ok)?.id });

/** A device that has never chosen a host starts on one that answers: the first, unless the
 *  overview says it gives no answer. Decided once, without holding up the start. */
export function StartOnAnsweringHost() {
  const { pathname } = useLocation();
  const start = useOverview({ interval: false, select: startOf }).data;
  const decided = useRef(false);
  useEffect(() => {
    if (!start || decided.current) return;
    decided.current = true;
    // Not on the screen of one guest or storage: another host has another one by that name.
    if (getHostId() === null && start.silent && start.up !== undefined && pathname.split("/").filter(Boolean).length < 2) switchHost(start.up);
  }, [start, pathname]);
  return null;
}
