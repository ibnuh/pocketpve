import { useEffect } from "react";

/** Keep the screen awake while `active` (best effort: the Wake Lock API needs a secure
 *  context and is simply absent otherwise). */
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const wl = navigator.wakeLock;
    if (!wl) return;
    let lock: WakeLockSentinel | undefined;
    let gone = false;
    const acquire = () => {
      if (document.visibilityState !== "visible") return;
      wl.request("screen").then(
        (l) => {
          if (gone) void l.release().catch(() => {});
          else lock = l;
        },
        () => {},
      );
    };
    acquire();
    // The lock is dropped whenever the tab is hidden: take it again on return.
    document.addEventListener("visibilitychange", acquire);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}
