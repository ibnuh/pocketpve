/** Resolves once the page is visible (at once when it already is). Polls wait for it: every
 *  request counts as use for the app lock, so none goes out while nobody can see the page. */
export function pageVisible(): Promise<void> {
  if (typeof document === "undefined" || document.visibilityState !== "hidden") return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", check);
      resolve();
    };
    document.addEventListener("visibilitychange", check);
  });
}
