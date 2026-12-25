import { useEffect, useState } from "react";
import { createStore, useStore } from "../../lib/store.ts";

/** How much of the window's bottom a bar takes: a console frame's key bar (terminal keys,
 *  display keys) or the guest table's bulk actions bar, 0 while neither shows. The bar's
 *  owner keeps it current: the height changes with the compact layout and when the keyboard
 *  replaces the safe-area padding, so the dock floats above the bar instead of covering it. */
const store = createStore(0);

export function setBarInset(px: number): void {
  store.set(px);
}

export function useBarInset(): number {
  return useStore(store);
}

/** For a bar fixed to the bottom of the window: put the ref on it, and leave `height` of room
 *  under the page's content. The inset follows it while it is mounted. */
export function useMeasuredBar(): [(bar: HTMLDivElement | null) => void, number] {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!bar) return;
    const report = () => {
      setHeight(bar.offsetHeight);
      // From the window's bottom: below desktop width the bar sits above the tab bar.
      setBarInset(window.innerHeight - bar.getBoundingClientRect().top);
    };
    const ro = new ResizeObserver(report);
    ro.observe(bar);
    window.addEventListener("resize", report);
    report();
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
      setHeight(0);
      setBarInset(0);
    };
  }, [bar]);
  return [setBar, height];
}
