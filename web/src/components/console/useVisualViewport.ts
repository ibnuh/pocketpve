import { useEffect, useRef, useState } from "react";

export interface VisibleArea {
  /** Height of the part of the page that is actually visible (above the on-screen keyboard). */
  height: number;
  width: number;
  /** How far the visual viewport is scrolled inside the layout viewport (iOS pushes the
   *  page up when the keyboard opens). */
  top: number;
  left: number;
  /** Best guess: the on-screen keyboard is showing. */
  keyboardOpen: boolean;
}

function read(): Omit<VisibleArea, "keyboardOpen"> {
  const vv = window.visualViewport;
  if (!vv) return { height: window.innerHeight, width: window.innerWidth, top: 0, left: 0 };
  return { height: Math.round(vv.height), width: Math.round(vv.width), top: Math.max(0, Math.round(vv.offsetTop)), left: Math.max(0, Math.round(vv.offsetLeft)) };
}

/** Tracks the visual viewport. Neither iOS Safari nor Android Chrome (108+) resize the
 *  layout viewport when the keyboard opens, so `100dvh` and `position: fixed; bottom: 0`
 *  end up behind the keyboard; only `window.visualViewport` knows the visible rectangle.
 *  The keyboard is detected as "much shorter than the tallest viewport seen at this width"
 *  (the reference resets on rotation). */
export function useVisualViewport(): VisibleArea {
  const tallest = useRef({ width: 0, height: 0 });
  const compute = (): VisibleArea => {
    const v = read();
    const t = tallest.current;
    if (Math.abs(t.width - v.width) > 1) tallest.current = { width: v.width, height: v.height };
    else if (v.height > t.height) t.height = v.height;
    return { ...v, keyboardOpen: v.height < tallest.current.height - 120 };
  };
  const [area, setArea] = useState<VisibleArea>(compute);

  useEffect(() => {
    let raf = 0;
    const update = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const next = compute();
        setArea((prev) =>
          prev.height === next.height && prev.width === next.width && prev.top === next.top && prev.left === next.left && prev.keyboardOpen === next.keyboardOpen
            ? prev
            : next,
        );
      });
    };
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    update();
    return () => {
      cancelAnimationFrame(raf);
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
    // compute only reads refs and globals
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return area;
}
