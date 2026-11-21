/** "Install app" (PWA) support. Chromium browsers fire `beforeinstallprompt` once, early, and
 *  only that event can open the install dialog, so it is captured at startup (main.tsx imports
 *  this module) and kept for the Settings screen. Safari has no such API: iOS users add the app
 *  from the Share menu, so the screen shows those steps instead. */
import { useSyncExternalStore } from "react";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallState =
  /** Running as the installed app (or installed during this visit). */
  | "installed"
  /** The browser offered an install dialog: `promptInstall()` opens it. */
  | "available"
  /** iPhone or iPad: Share, then "Add to Home Screen". */
  | "ios"
  /** Plain http on a non-localhost address: browsers only install over HTTPS. */
  | "insecure"
  /** No dialog offered (yet): point at the browser menu. */
  | "manual";

let deferred: InstallPromptEvent | undefined;
let installed = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); // keep the browser's own mini-infobar out of the way; Settings offers it
    deferred = e as InstallPromptEvent;
    emit();
  });
  window.addEventListener("appinstalled", () => {
    installed = true;
    deferred = undefined;
    emit();
  });
  window.matchMedia?.("(display-mode: standalone)").addEventListener?.("change", emit);
}

const isStandalone = () =>
  installed ||
  window.matchMedia?.("(display-mode: standalone)").matches ||
  window.matchMedia?.("(display-mode: fullscreen)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

const isIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function snapshot(): InstallState {
  if (isStandalone()) return "installed";
  if (deferred) return "available";
  if (!window.isSecureContext) return "insecure";
  if (isIos()) return "ios";
  return "manual";
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    snapshot,
    () => "manual" as const,
  );
}

/** Opens the browser's install dialog. Resolves true when the user accepted. */
export async function promptInstall(): Promise<boolean> {
  const e = deferred;
  if (!e) return false;
  deferred = undefined; // the event can be used once
  emit();
  await e.prompt();
  const { outcome } = await e.userChoice;
  if (outcome === "accepted") installed = true;
  emit();
  return outcome === "accepted";
}
