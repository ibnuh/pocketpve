/**
 * Which sign-ins are allowed, and which relying party (origin and rpId) a WebAuthn request
 * belongs to.
 */
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { forwardedHost, hostAllowed, requestHost } from "../http.ts";
import type { AuthData, StoredPasskey } from "./store.ts";

/**
 * What a password sign-in needs:
 * - `password`: the password alone (no TOTP set up, and AUTH_REQUIRE_2FA off or nothing set up).
 * - `password+totp`: the password and a TOTP or recovery code (TOTP is on).
 * - `refused`: AUTH_REQUIRE_2FA=1 and passkeys exist but no TOTP, so only a passkey signs in.
 *
 * The rule is global, not per host name: with AUTH_REQUIRE_2FA=1 a passkey made on one origin
 * also turns password-only sign-in off on the other. Enrol TOTP (it works everywhere) or add
 * a passkey on each origin before turning it on.
 */
export type PasswordLogin = "password" | "password+totp" | "refused";

export function passwordLoginPolicy(data: Pick<AuthData, "passkeys" | "totp">, require2fa: boolean): PasswordLogin {
  if (data.totp) return "password+totp";
  if (require2fa && data.passkeys.length > 0) return "refused";
  return "password";
}

export interface RelyingParty {
  /** The page origin as the browser reports it, e.g. https://pocket.example.dev. */
  origin: string;
  /** The host name (no port) that passkeys are bound to. */
  rpId: string;
}

type HeaderValue = string | string[] | undefined;
const first = (v: HeaderValue) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim().toLowerCase();

/**
 * The relying party of a request, from its `Origin`. The origin must be a secure context with a
 * host name (https, or http on localhost), listed in APP_ALLOWED_HOSTS when that is set, and
 * the host the request was sent to. Returns an error message otherwise.
 */
export function relyingParty(
  headers: { origin?: HeaderValue; host?: HeaderValue; "x-forwarded-host"?: HeaderValue },
  allowedHosts: readonly string[],
  req?: IncomingMessage,
  trustedProxies: readonly string[] = [],
): RelyingParty | string {
  const origin = first(headers.origin);
  if (!origin) return "The request has no Origin header";
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "The Origin header is not a URL";
  }
  const name = url.hostname;
  if (isIP(name) || name.startsWith("[")) return "Passkeys need a host name, not an IP address";
  const local = name === "localhost" || name.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return "Passkeys need HTTPS";
  if (!hostAllowed(allowedHosts, url.host)) return "This host name is not in APP_ALLOWED_HOSTS";
  // The same rule as the CSRF origin check: Host or a trusted proxy's X-Forwarded-Host.
  if (first(headers.host) !== url.host && forwardedHost(headers, req, trustedProxies) !== url.host)
    return "The Origin does not match the host the request was sent to";
  return { origin: url.origin, rpId: name };
}

/**
 * Why a passkey may not be used from this page, or null. A browser offers it to every port of its
 * host name, so another service on that name could ask for it and hand the answer to us. It works
 * at the address it was added at, and at a `host:port` that APP_ALLOWED_HOSTS names.
 */
export function passkeyAddressRefusal(passkey: Pick<StoredPasskey, "origin">, rp: RelyingParty, allowedHosts: readonly string[]): string | null {
  if (rp.origin === passkey.origin) return null;
  const url = new URL(rp.origin);
  const here = `${rp.rpId}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  if (allowedHosts.includes(here)) return null;
  return `This passkey was added at ${passkey.origin}. To use it here too, APP_ALLOWED_HOSTS on the server has to name ${here}, next to every other address you use`;
}

/** The host name the page was loaded from, for display only (GET requests carry no Origin). */
export function requestRpId(
  headers: { host?: HeaderValue; "x-forwarded-host"?: HeaderValue },
  req?: IncomingMessage,
  trustedProxies: readonly string[] = [],
): string | null {
  const host = requestHost(headers, req, trustedProxies);
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}
