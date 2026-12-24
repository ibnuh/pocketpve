/** Which URLs a Proxmox note may keep. Notes are written by people who may hold far fewer
 *  Proxmox rights than the API token, and a request to this app's own origin carries the
 *  session: `<img src="/api/pve/…">` would make the reader's browser call the API (some
 *  reads make the node connect to an address named in the URL). */

/** What a note may load by itself: only what it carries inside. (The Content-Security-Policy
 *  already refuses other origins, which leaves our own as the one a URL could reach.) */
export const noteResource = (url: string): boolean => /^data:image\//i.test(url.trim());

/** A link a note may offer: a section of the page, mail, or a web page somewhere else.
 *  `origin` is the app's own. Its host counts as the app on http and https alike: a proxy
 *  usually sends one on to the other. Another port is another service. */
export function noteLink(href: string, origin: string): boolean {
  if (href.startsWith("#")) return true;
  if (!/^(https?:|mailto:)/i.test(href)) return false;
  try {
    // Against the app's origin: `https:api/…` (no slashes) is relative to it.
    return new URL(href, origin).host !== new URL(origin).host;
  } catch {
    return false;
  }
}
