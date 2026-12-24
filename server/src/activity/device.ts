/**
 * Which device did it: the User-Agent family ("Android Chrome") and a short id of the session.
 * The raw User-Agent and the cookie itself are never stored.
 */
import { createHmac } from "node:crypto";
import { COOKIE_NAME, readCookie, readCookies, verifySession, type Session } from "../session.ts";

/** "Android Chrome", "iPhone Safari", "Windows Firefox"…; "Unknown device" when nothing matches. */
export function uaFamily(ua: string | undefined): string {
  if (!ua) return "Unknown device";
  const os = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /Macintosh|Mac OS X/.test(ua)
              ? "Mac"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? "Edge"
    : /SamsungBrowser\//.test(ua)
      ? "Samsung Internet"
      : /OPR\/|Opera/.test(ua)
        ? "Opera"
        : /Firefox\/|FxiOS\//.test(ua)
          ? "Firefox"
          : /HeadlessChrome\//.test(ua)
            ? "Headless Chrome"
            : /Chrome\/|CriOS\//.test(ua)
              ? "Chrome"
              : /Safari\//.test(ua)
                ? "Safari"
                : /curl\//i.test(ua)
                  ? "curl"
                  : "";
  return [os, browser].filter(Boolean).join(" ") || "Unknown device";
}

/**
 * A 6-character id for a session: from its random `sid` (kept when the cookie rolls over),
 * else from the token. Keyed with the session key, so the id says nothing about the cookie.
 */
export function sessionTag(key: string, token: string | undefined, session: Session | null): string | undefined {
  const source = session?.sid ?? (session && token ? token : undefined);
  if (!source) return undefined;
  return createHmac("sha256", key).update(`activity\0${source}`).digest("base64url").slice(0, 6);
}

export interface Who {
  device: string;
  session?: string;
}

/** The device of a request, from its headers (the websocket path has no Hono context). */
export function whoFromHeaders(key: string, cookieHeader: string | undefined, userAgent: string | undefined): Who {
  // A name, not access: the signature is enough, so a sign-out is still named by its session.
  // The first cookie with a good one, since a planted one can come first.
  const token = readCookies(cookieHeader, COOKIE_NAME).find((value) => verifySession(key, value));
  const tag = sessionTag(key, token, verifySession(key, token));
  return { device: uaFamily(userAgent), ...(tag ? { session: tag } : {}) };
}

/** The session a response just started, from its Set-Cookie (sign-in). */
export function whoFromSetCookie(key: string, setCookie: string | null, userAgent: string | undefined): Who {
  const token = setCookie ? readCookie(setCookie.split(";")[0], COOKIE_NAME) : undefined;
  const tag = sessionTag(key, token, verifySession(key, token));
  return { device: uaFamily(userAgent), ...(tag ? { session: tag } : {}) };
}
