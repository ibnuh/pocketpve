import { forwardRef, useContext } from "react";
import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { UNSAFE_NavigationContext } from "react-router";

export type FastLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target"> & {
  /** An absolute path inside the app, with its query: "/guests?f=running". */
  to: string;
};

/** react-router's `<Link>` for rows and buttons. `Link` reads the current location, so every
 *  one on screen renders again on each URL change: typing in a search box redrew all the
 *  links of a long list. This one reads only the navigator, which never changes. */
export const FastLink = forwardRef<HTMLAnchorElement, FastLinkProps>(function FastLink({ to, onClick, ...rest }, ref) {
  const { basename, navigator } = useContext(UNSAFE_NavigationContext);
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    // As Link does it: a new tab or a download stays the browser's business.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    // The address already shown takes no second history entry.
    if (e.currentTarget.href === window.location.href) navigator.replace(to);
    else navigator.push(to);
  };
  const base = basename.replace(/\/$/, "");
  const href = navigator.createHref(base && to === "/" ? base : base + to);
  return <a {...rest} ref={ref} href={href} onClick={click} />;
});
