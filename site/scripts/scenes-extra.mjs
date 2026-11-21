// Scenes for app screens beyond the dashboard and guest list. Kept apart so a screen that
// is not finished yet can be removed from the run without touching capture.mjs.
import * as fx from "./demo-fixtures.mjs";

const guest = "/guests/lxc/112";

/** Scrolls so the first element with exactly this text sits `offset` px below the top. */
const scrollToText = (page, text, offset = 110) =>
  page.evaluate(([t, off]) => {
    const el = [...document.querySelectorAll("h1,h2,h3,p,span,div")].find((e) => e.childElementCount === 0 && e.textContent.trim() === t);
    if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - off);
  }, [text, offset]);
export default [
  // `expect` names something only the finished screen shows; without it the scene fails.
  { name: "guest-detail", path: guest, wait: 11_500, expect: (p) => p.getByRole("link", { name: "Console" }).or(p.getByRole("button", { name: "Console" })) },
  { name: "guest-metrics", path: `${guest}?tab=metrics`, wait: 1500, expect: (p) => p.locator(".uplot") },
  { name: "guest-config", path: `${guest}?tab=config`, wait: 900, expect: (p) => p.getByText("Start at boot") },
  { name: "guest-snapshots", path: `${guest}?tab=snapshots`, wait: 900, expect: (p) => p.getByText("pre-upgrade") },
  { name: "guest-backups", path: `${guest}?tab=backups`, wait: 900, expect: (p) => p.getByRole("button", { name: /Back up now/ }) },
  { name: "guest-firewall", path: `${guest}?tab=firewall`, wait: 1200, expect: (p) => p.getByText("Media server from the LAN") },
  { name: "storage", path: "/storage", wait: 1200, expect: (p) => p.getByText("All storages") },
  { name: "storage-forecast", path: "/storage/local-zfs?tf=month", wait: 1500, expect: (p) => p.getByText(/full in/i).first() },
  { name: "storage-detail", path: "/storage/backups", wait: 1200, expect: (p) => p.getByText(/backups in \d+ groups/) },
  { name: "tasks", path: "/tasks", wait: 900, expect: (p) => p.getByText("Today") },
  { name: "task-log", path: `/tasks/${encodeURIComponent(fx.tasks()[0].upid)}`, wait: 1500, expect: (p) => p.getByText(/INFO: starting new backup job/) },
  { name: "node", path: "/node", wait: 1500, expect: (p) => p.getByRole("tab").first() },
  { name: "node-services", path: "/node?tab=services", wait: 1200, expect: (p) => p.getByText("pveproxy") },
  { name: "node-disks", path: "/node?tab=disks", wait: 1200, expect: (p) => p.getByText(/990 PRO/).first() },
  { name: "node-updates", path: "/node?tab=updates", wait: 1200, setup: (s) => (s.reboot = true), expect: (p) => p.getByText("pve-manager") },
  { name: "node-logs", path: "/node?tab=logs", wait: 1200, expect: (p) => p.getByText(/vzdump/).first() },
  { name: "console", path: "/console/lxc/112", wait: 2500, expect: (p) => p.locator(".xterm") },
  { name: "backups", path: "/backups", wait: 1500, expect: (p) => p.getByText("win11-lab").first() },
  { name: "alerts", path: "/alerts", wait: 1200, expect: (p) => p.getByText("local-zfs is 91% full") },
  {
    name: "create-ct",
    path: "/guests/new/ct",
    wait: 1500,
    act: async (p) => {
      await p.getByLabel("Hostname").fill("web-02");
      await p.getByLabel("Root password").fill("demo-password-123");
      await p.getByLabel("Confirm password").fill("demo-password-123");
      await p.evaluate(() => document.activeElement?.blur());
    },
    expect: (p) => p.getByText("Root disk"),
  },
  { name: "settings", path: "/settings", wait: 1200, act: (p) => scrollToText(p, "Security", 96), expect: (p) => p.getByText("Pixel phone") },
  { name: "themes", path: "/settings", wait: 1200, act: (p) => scrollToText(p, "Appearance", 96), expect: (p) => p.getByText("Midnight") },
  { name: "activity", path: "/activity", wait: 1200, expect: (p) => p.getByText(/Rebooted VM 101/) },
];
