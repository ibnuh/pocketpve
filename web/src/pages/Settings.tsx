import { CircleCheck, Download, Ellipsis, History, LogOut, RefreshCw, Share, SquarePlus } from "lucide-react";
import { Suspense, lazy, useState } from "react";
import { app } from "../lib/api.ts";
import { qk, queryClient, useSession } from "../lib/queries.ts";
import { promptInstall, useInstallState } from "../lib/install.ts";
import { checkForUpdate } from "../lib/sw.ts";
import { NotificationSettings } from "../components/settings/Notifications.tsx";
import { AppearanceSettings } from "../components/settings/Appearance.tsx";
import { toast } from "../lib/toast.ts";
import { HostList } from "../components/HostSwitcher.tsx";
import { Button, Card, KeyValue, ListRow, Page, Section, StatusBadge } from "../components/ui/index.ts";
import { TerminalSettings } from "../components/settings/TerminalSettings.tsx";
import { SecuritySettings } from "../components/settings/Security.tsx";
import { AgentSettings } from "../components/settings/Agents.tsx";

// Demo build only: what the demo is, and its reset.
const demoUi = import.meta.env.VITE_DEMO ? () => import("../demo/ui.tsx") : null;
const DemoSettings = demoUi ? lazy(() => demoUi().then((m) => ({ default: m.DemoSettings }))) : null;

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="num flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-3 text-xs font-semibold text-fg-2">
        {n}
      </span>
      <span className="pt-0.5 text-sm leading-relaxed">{children}</span>
    </li>
  );
}

/** A UI label inside a step; an icon inside it sits on the text baseline. */
const Inline = ({ children }: { children: React.ReactNode }) => (
  <span className="whitespace-nowrap font-medium text-fg [&>svg]:mr-1 [&>svg]:inline-block [&>svg]:align-[-2px]">{children}</span>
);

function InstallApp() {
  const state = useInstallState();
  const [busy, setBusy] = useState(false);
  const install = async () => {
    setBusy(true);
    try {
      if (await promptInstall()) toast("PocketPVE installed", { tone: "ok" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Install app">
      <Card>
        {state === "installed" ? (
          <p className="flex items-center gap-2 text-sm">
            <CircleCheck size={18} className="shrink-0 text-ok" aria-hidden />
            Installed on this device. It opens full screen from your home screen.
          </p>
        ) : (
          <div className="space-y-3">
            <p className="text-sm leading-relaxed text-fg-2">
              Add PocketPVE to your home screen. It opens full screen like a native app, with its own icon.
            </p>
            {state === "available" && (
              <Button variant="primary" full loading={busy} onClick={() => void install()} icon={<Download size={18} aria-hidden />}>
                Install app
              </Button>
            )}
            {state === "ios" && (
              <ol className="space-y-2.5">
                <Step n={1}>
                  In Safari, tap{" "}
                  <Inline>
                    <Share size={15} aria-hidden /> Share
                  </Inline>{" "}
                  in the toolbar.
                </Step>
                <Step n={2}>
                  Scroll down and choose{" "}
                  <Inline>
                    <SquarePlus size={15} aria-hidden /> Add to Home Screen
                  </Inline>
                  .
                </Step>
                <Step n={3}>
                  Tap <Inline>Add</Inline>.
                </Step>
              </ol>
            )}
            {state === "manual" && (
              <ol className="space-y-2.5">
                <Step n={1}>
                  Open the browser menu{" "}
                  <Inline>
                    <Ellipsis size={15} aria-hidden />
                  </Inline>
                  .
                </Step>
                <Step n={2}>
                  Choose <Inline>Install app</Inline> or <Inline>Add to Home screen</Inline>.
                </Step>
              </ol>
            )}
            {state === "insecure" && (
              <p className="rounded-control bg-warn-soft px-3 py-2.5 text-sm leading-relaxed">
                Browsers only install apps from an <strong className="font-semibold">https://</strong> address. Open PocketPVE
                over HTTPS (for example through <span className="font-mono text-13">tailscale serve</span> or a reverse
                proxy with a certificate) to install it.
              </p>
            )}
          </div>
        )}
      </Card>
    </Section>
  );
}

export default function Settings() {
  const me = useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [checking, setChecking] = useState(false);

  const signOut = async () => {
    setSigningOut(true);
    try {
      await app.post("auth/logout");
    } catch {
      /* the cookie may already be gone; show the login screen either way */
    }
    queryClient.setQueryData(qk.me, { authenticated: false });
    queryClient.removeQueries({ queryKey: ["pve"] });
    queryClient.removeQueries({ queryKey: ["host"] });
  };

  const update = async () => {
    setChecking(true);
    const available = await checkForUpdate();
    setChecking(false);
    if (available) window.location.reload();
    else toast("You are on the latest version", { tone: "ok" });
  };

  return (
    <Page title="Settings" back="/">
      {DemoSettings && (
        <Suspense fallback={null}>
          <DemoSettings />
        </Suspense>
      )}

      <InstallApp />

      <NotificationSettings />

      <AppearanceSettings />

      {((me?.hosts?.length ?? 0) > 1 || me?.hosts?.some((h) => h.features.wol)) && (
        <Section title={(me?.hosts?.length ?? 0) > 1 ? "Proxmox host" : "Wake-on-LAN"}>
          <HostList />
        </Section>
      )}

      <Section title="Connection">
        <Card pad="none">
          <KeyValue
            items={[
              { label: "Proxmox URL", value: me?.pve.url, mono: true, wrap: true },
              { label: "API token", value: me?.pve.tokenId, mono: true, wrap: true },
              { label: "Node", value: me?.node, mono: true },
              {
                label: "Mode",
                value: me?.readOnly ? (
                  <StatusBadge tone="warn" label="read-only" />
                ) : (
                  <StatusBadge tone="ok" label="read / write" />
                ),
              },
              {
                label: "Protected guests",
                value: me?.protectedVmids.length ? me.protectedVmids.join(", ") : "none",
                mono: true,
                wrap: true,
              },
              { label: "Host sensors", value: me?.features.sensors ? "enabled" : "not configured" },
            ]}
          />
        </Card>
        <p className="mt-2 px-1 text-xs leading-relaxed text-fg-3">
          Protected guests and read-only mode are enforced by the server (PROTECTED_VMIDS, READ_ONLY) and cannot be
          changed from the app.
        </p>
      </Section>

      <TerminalSettings />

      {import.meta.env.VITE_DEMO ? (
        <Section title="Security">
          <Card>
            <p className="text-sm leading-relaxed text-fg-2">
              Passkeys, two-factor codes (TOTP), single sign-on (OIDC) and the app lock are not available in the demo: they
              need a real PocketPVE server.
            </p>
          </Card>
        </Section>
      ) : (
        <SecuritySettings />
      )}

      <AgentSettings />

      <Section title="Activity">
        <Card pad="none">
          <ListRow
            leading={<History size={20} className="text-fg-2" aria-hidden />}
            title="Activity log"
            subtitle="What was done through PocketPVE, and when"
            chevron
            to="/activity"
          />
        </Card>
      </Section>

      <Section title="App">
        <Card pad="none">
          <KeyValue items={[{ label: "Version", value: __APP_VERSION__, mono: true }]} />
          <div className="p-3">
            <Button full onClick={() => void update()} loading={checking} icon={<RefreshCw size={16} aria-hidden />}>
              Check for update
            </Button>
          </div>
        </Card>
      </Section>

      <Button
        variant="danger-soft"
        full
        onClick={() => void signOut()}
        loading={signingOut}
        icon={<LogOut size={18} aria-hidden />}
      >
        Sign out
      </Button>
    </Page>
  );
}
