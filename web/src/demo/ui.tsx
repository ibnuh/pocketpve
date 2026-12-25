/** Demo-only screens and chrome: the strip at the top of the shell, the "About this demo"
 *  card in Settings and the graphical-console placeholder. Lazily loaded by the demo build;
 *  the normal build never references this file. */
import { ExternalLink, FlaskConical, MonitorX, RotateCcw, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { forgetHosts } from "../lib/host-memory.ts";
import { queryClient } from "../lib/queries.ts";
import { clearTrackedTasks } from "../lib/tasks.ts";
import { toast } from "../lib/toast.ts";
import { Button, Card, ConfirmSheet, KeyValue, Section } from "../components/ui/index.ts";
import { ConsoleFrame, ConsoleOverlay } from "../components/console/ConsoleFrame.tsx";
import { demoServer } from "./server.ts";

export const GITHUB_URL = "https://github.com/ibnuh/pocketpve";
/** The landing page: the demo is published in its `demo/` folder. */
const LANDING_URL = "../";

/** Thin strip above every screen: says this is the demo, links to its explanation. */
export function DemoStrip() {
  return (
    <div role="region" aria-label="Demo" className="border-b border-line bg-accent-soft pt-sat desk:pl-[var(--rail)]">
      <div className="mx-auto flex max-w-page items-center gap-2 px-gutter py-1.5 text-13 desk:max-w-desk desk:px-8">
        <span className="rounded-chip bg-accent px-1.5 py-0.5 text-2xs font-semibold text-accent-fg" data-testid="demo-badge">
          Demo
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-2">Simulated data, all in your browser</span>
        <Link to="/settings" className="tap-area shrink-0 font-medium text-accent">
          About
        </Link>
      </div>
    </div>
  );
}

/** Wipes the demo's state (IndexedDB and this device's app settings) and starts over. */
export async function resetDemo(): Promise<void> {
  await demoServer().reset();
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("pocketpve.") && key !== "pp.alerts.collapsed" && key !== "pp-term-prefs") continue;
      localStorage.removeItem(key);
      // Favourites and terminal settings are also held in memory, and a tab does not hear its
      // own changes: tell them what another tab would.
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }
  } catch {
    // storage blocked: nothing to clear
  }
  clearTrackedTasks();
  forgetHosts();
  queryClient.clear();
}

/** A secondary button that leaves the app (a plain navigation, no fetch). */
function OutLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      rel="noopener"
      className="inline-flex h-touch w-full min-w-0 select-none items-center justify-center gap-2 rounded-control border border-line bg-surface-2 px-4 text-15 font-medium text-fg active:bg-surface-3"
    >
      <ExternalLink size={16} aria-hidden />
      <span className="truncate">{children}</span>
    </a>
  );
}

/** First card of Settings in the demo. */
export function DemoSettings() {
  const [confirm, setConfirm] = useState(false);
  // Known already when the app has had an answer: no placeholder that the value then outgrows.
  const [kind, setKind] = useState<string | undefined>(() => (demoServer().state ? demoServer().storageKind : undefined));
  const navigate = useNavigate();
  useEffect(() => {
    void demoServer()
      .init()
      .then(() => setKind(demoServer().storageKind));
  }, []);

  return (
    <Section title="About this demo">
      <div id="demo" className="scroll-mt-4" />
      <Card>
        <div className="flex items-start gap-3">
          <FlaskConical size={20} className="mt-0.5 shrink-0 text-accent" aria-hidden />
          <div className="space-y-2 text-sm leading-relaxed text-fg-2">
            <p>
              <strong className="font-semibold text-fg">This is a demo with simulated data.</strong> There is no server and no
              Proxmox host: three invented hosts live in your browser, and every action you take (power, snapshots, backups,
              config edits, alerts) changes only that simulation.
            </p>
            <p>
              Sign-in, passkeys, two-factor codes, the app lock, push notifications and the graphical console need a real
              server, so they are off here. The terminal is a small pretend shell: try <code className="font-mono text-fg">help</code>.
            </p>
          </div>
        </div>
      </Card>
      <Card pad="none" className="mt-3">
        <KeyValue items={[{ label: "Saved in", value: kind === undefined ? "…" : kind === "indexeddb" ? "this browser (IndexedDB)" : "memory only (lost on reload)" }]} />
        <div className="grid gap-2 p-3">
          <Button variant="danger-soft" full icon={<RotateCcw size={16} aria-hidden />} onClick={() => setConfirm(true)}>
            Reset demo
          </Button>
          <div className="grid grid-cols-2 gap-2">
            <OutLink href={LANDING_URL}>Landing page</OutLink>
            <OutLink href={GITHUB_URL}>GitHub</OutLink>
          </div>
        </div>
      </Card>
      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Reset the demo?"
        subject="Everything you changed"
        subjectDetail="Guests, snapshots, backups, alerts, the activity log, favourites and terminal settings"
        message="The demo starts over with its original hosts and data. Your theme stays."
        confirmLabel="Reset demo"
        onConfirm={async () => {
          await resetDemo();
          setConfirm(false);
          toast("Demo reset", { tone: "ok" });
          void navigate("/");
        }}
      />
    </Section>
  );
}

/** A note where a real server is needed. */
export function NotInDemo({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Section title={title}>
      <Card>
        <p className="text-sm leading-relaxed text-fg-2">{children}</p>
      </Card>
    </Section>
  );
}

/** Stands in for noVNC: there is no VM screen to show. */
export function VncPlaceholder({ title, detail, backTo, serialPath, allowSwitch, currentKey }: { title: string; detail: string; backTo: string; serialPath: string; node?: string; vmid?: number; allowSwitch: boolean; currentKey: string }) {
  return (
    <ConsoleFrame title={title} detail={detail} state="closed" backTo={backTo} allowSwitch={allowSwitch} currentKey={currentKey}>
      {() => (
        <ConsoleOverlay>
          <div className="flex items-start gap-3">
            <MonitorX size={22} className="mt-0.5 shrink-0 text-fg-2" aria-hidden />
            <div>
              <h2 className="font-semibold">Graphical console isn't available in the demo</h2>
              <p className="mt-1 text-sm leading-relaxed text-fg-2">
                On a real host this shows the VM's screen through noVNC, with a key bar for Ctrl, Alt and the arrows. The
                terminal works in the demo: open a container's console or the node shell.
              </p>
            </div>
          </div>
          <div className="mt-4 grid gap-2">
            <Button full to={serialPath} icon={<SquareTerminal size={16} aria-hidden />}>
              Serial terminal instead
            </Button>
            <Button full variant="ghost" to={backTo}>
              Back
            </Button>
          </div>
        </ConsoleOverlay>
      )}
    </ConsoleFrame>
  );
}
