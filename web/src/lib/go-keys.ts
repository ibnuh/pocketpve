/** "g" and then a letter goes to a screen. The key logic; AppShell listens. */

export const GO_KEYS = [
  { key: "h", label: "Home", to: "/" },
  { key: "g", label: "Guests", to: "/guests" },
  { key: "s", label: "Storage", to: "/storage" },
  { key: "b", label: "Backups", to: "/backups" },
  { key: "n", label: "Node", to: "/node" },
  { key: "t", label: "Tasks", to: "/tasks" },
  { key: "a", label: "Alerts", to: "/alerts" },
  { key: "c", label: "Activity", to: "/activity" },
  { key: ",", label: "Settings", to: "/settings" },
] as const;

export const GO_PREFIX = "g";
/** How long after the "g" the second key still counts. */
export const GO_WINDOW_MS = 1000;

export interface GoStep {
  /** When the prefix was pressed, while the second key is awaited. */
  armedAt?: number;
  /** Where to go now. */
  to?: string;
}

export function goStep(armedAt: number | undefined, key: string, now: number): GoStep {
  if (armedAt !== undefined && now - armedAt <= GO_WINDOW_MS) {
    const hit = GO_KEYS.find((x) => x.key === key);
    return hit ? { to: hit.to } : {};
  }
  return key === GO_PREFIX ? { armedAt: now } : {};
}
