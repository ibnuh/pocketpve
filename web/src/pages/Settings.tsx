import { Download, Ellipsis, History, LogOut, RefreshCw, Share, SquarePlus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { readNow } from "../lib/ahead.ts";
import type { PageReads, Reads } from "../lib/ahead.ts";
import { alertSettingsQuery, devicePushQuery, forgetPush } from "../lib/alerts.ts";
import { errorMessage } from "../lib/api.ts";
import { logout } from "../lib/auth.ts";
import { channelsQuery } from "../lib/channels.ts";
import { clearSession, useSession } from "../lib/queries.ts";
import { promptInstall, useInstallState } from "../lib/install.ts";
import { checkForUpdate } from "../lib/sw.ts";
import { NotificationSettings } from "../components/settings/Notifications.tsx";
import { AppearanceSettings } from "../components/settings/Appearance.tsx";
import { toast } from "../lib/toast.ts";
import { HostList } from "../components/HostSwitcher.tsx";
import { Button, Card, KeyValue, ListRow, Page, Section, StatusBadge, Tabs } from "../components/ui/index.ts";
import type { TabItem } from "../components/ui/index.ts";
import { TerminalSettings } from "../components/settings/TerminalSettings.tsx";
import { SecuritySettings } from "../components/settings/Security.tsx";
import { AgentSettings } from "../components/settings/Agents.tsx";
import { SectionNav } from "../components/settings/SectionNav.tsx";
import { COLUMNS } from "../components/settings/layout.ts";
import { scrollMotion, useDesk } from "../lib/media.ts";

// Demo build only: what the demo is, and its reset.
// Awaited with this page's code: its card is the first one, so arriving later it would push everything down.
const DemoSettings = import.meta.env.VITE_DEMO ? (await import("../demo/ui.tsx")).DemoSettings : null;

const SECTIONS = ["general", "notifications", "security", "connection"] as const;
type SettingsSection = (typeof SECTIONS)[number];

const SECTION_TABS: TabItem<SettingsSection>[] = [
  { value: "general", label: "General" },
  { value: "notifications", label: "Notifications" },
  { value: "security", label: "Security" },
  { value: "connection", label: "Connection" },
];

const HASH_TO_SECTION: Record<string, SettingsSection> = {
  notifications: "notifications",
  agents: "security",
};

const sectionReads = (section: string | undefined): Reads =>
  section === "notifications" ? [alertSettingsQuery, channelsQuery, !import.meta.env.VITE_DEMO && devicePushQuery] : [];

export const reads: PageReads = ({ search }) => sectionReads(search.get("section") ?? undefined);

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

  // Running as the installed app: nothing left to say.
  if (state === "installed") return null;

  return (
    <Section title="Install app">
      <Card>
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
              over HTTPS (for example through <span tabIndex={-1} className="select-text font-mono text-13">tailscale serve</span> or a reverse
              proxy with a certificate) to install it.
            </p>
          )}
        </div>
      </Card>
    </Section>
  );
}

export default function Settings() {
  const me = useSession();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const [checking, setChecking] = useState(false);
  const desk = useDesk();
  const content = useRef<HTMLDivElement>(null);

  const rawSection = params.get("section");
  const validParam = rawSection && (SECTIONS as readonly string[]).includes(rawSection) ? (rawSection as SettingsSection) : undefined;
  const hashTarget = location.hash.replace(/^#/, "");
  const hashSection = hashTarget ? HASH_TO_SECTION[hashTarget] : undefined;
  const section: SettingsSection = validParam ?? hashSection ?? "general";

  const setSection = useCallback(
    (next: SettingsSection) => {
      if (next === section && !location.hash) return;
      const p = new URLSearchParams(params);
      if (next === "general") p.delete("section");
      else p.set("section", next);
      const search = p.toString();
      void navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: "" }, { replace: true, preventScrollReset: true });
      window.scrollTo(0, 0);
    },
    [location.hash, location.pathname, navigate, params, section],
  );

  // /settings#notifications and #agents (links in push messages and on Alerts): scroll to the
  // target once mounted.
  useEffect(() => {
    if (!hashTarget) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(hashTarget)?.scrollIntoView({ behavior: scrollMotion(), block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [hashTarget]);

  const signOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } catch (e) {
      // The session may still be there: a login screen would only look like being signed out.
      setSigningOut(false);
      toast("Could not sign out", { tone: "error", detail: errorMessage(e) });
      return;
    }
    void forgetPush().catch(() => {});
    clearSession();
  };

  const update = async () => {
    setChecking(true);
    const available = await checkForUpdate();
    setChecking(false);
    if (available) window.location.reload();
    else if (available === null) toast("Could not check for updates", { tone: "error" });
    else toast("You are on the latest version", { tone: "ok" });
  };

  const press = (next: SettingsSection) => readNow(sectionReads(next));

  const agents = (
    <div id="agents" className="scroll-mt-28">
      <AgentSettings />
    </div>
  );

  const activity = (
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
  );

  return (
    <Page
      title="Settings"
      back="/"
      inSidebar
      desk
      toolbar={desk ? undefined : <Tabs label="Settings sections" items={SECTION_TABS} value={section} onChange={setSection} onPress={press} />}
    >
      <div className="desk:flex desk:items-start desk:gap-8">
        {desk && <SectionNav items={SECTION_TABS} value={section} onChange={setSection} onPress={press} content={content} />}
        <div ref={content} className="desk:@container desk:min-w-0 desk:max-w-[72rem] desk:flex-1">
      {section === "general" && (
        <>
          <div className={COLUMNS}>
            {DemoSettings && <DemoSettings />}

            <InstallApp />
          </div>

          <AppearanceSettings />

          <div className={COLUMNS}>
            {((me?.hosts?.length ?? 0) > 1 || me?.hosts?.some((h) => h.features.wol)) && (
              <Section title={(me?.hosts?.length ?? 0) > 1 ? "Proxmox host" : "Wake-on-LAN"}>
                <HostList />
              </Section>
            )}

            <div>
              <Section title="App">
                <Card pad="none">
                  <KeyValue
                    items={[
                      { label: "Version", value: __APP_VERSION__, mono: true },
                      { label: "Libraries and fonts", wrap: true, value: <a href={`${import.meta.env.BASE_URL}licenses.txt`} target="_blank" rel="noopener" className="tap-area text-accent underline">Licences</a> },
                    ]}
                  />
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
                className="desk:w-auto desk:px-6"
                onClick={() => void signOut()}
                loading={signingOut}
                icon={<LogOut size={18} aria-hidden />}
              >
                Sign out
              </Button>
            </div>
          </div>
        </>
      )}

      {section === "notifications" && <NotificationSettings />}

      {section === "security" &&
        (import.meta.env.VITE_DEMO ? (
          <div className={COLUMNS}>
            <Section title="Security">
              <Card>
                <p className="text-sm leading-relaxed text-fg-2">
                  Passkeys, two-factor codes (TOTP), single sign-on (OIDC) and the app lock are not available in the demo: they
                  need a real PocketPVE server.
                </p>
              </Card>
            </Section>
            <div>
              {agents}
              {activity}
            </div>
          </div>
        ) : (
          <SecuritySettings>
            {agents}
            {activity}
          </SecuritySettings>
        ))}

      {section === "connection" && (
        <div className={COLUMNS}>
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
            <p className="mt-1.5 px-1 text-xs leading-relaxed text-fg-3">
              Hosts are added on the server: several Proxmox installs are listed in a JSON file named by HOSTS_FILE.
            </p>
          </Section>

          <TerminalSettings />
        </div>
      )}
        </div>
      </div>
    </Page>
  );
}
