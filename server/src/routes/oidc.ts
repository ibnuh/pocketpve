/**
 * OpenID Connect sign-in and unlock (`/api/auth/oidc/*`). Both are browser navigations, not
 * fetches: `start` redirects to the provider, the provider redirects back to `callback`,
 * and that one redirects to the app (`/`, or `/?oidc_error=<code>` when it failed).
 *
 * Sign-in starts a session with method `oidc` and the user's subject and e-mail; it counts as
 * a fresh check only when the login at the provider is recent (or it does not say). Unlock
 * (`?purpose=unlock`, also the fresh check of a session without an app lock) asks the
 * provider for a fresh login (prompt=login, max_age=0), needs the same browser to come back
 * (the signed transaction cookie names the session), and for a session that signed in with
 * OIDC the same subject. It starts no new session. A sign-in from a device whose app lock is
 * on asks for a fresh login too, and keeps the lock.
 */
import { Hono } from "hono";
import * as client from "openid-client";
import { capValue, logSafe } from "../activity/redact.ts";
import type { RefusalBudget } from "../activity/refusals.ts";
import { whoFromHeaders } from "../activity/device.ts";
import { REVERIFY_MS } from "../auth/applock.ts";
import type { AuthKit } from "../auth/kit.ts";
import { confirmOwner, requestIp } from "../auth/kit.ts";
import { OidcError, TX_COOKIE, accessRefusal, identityOf, signTx, txCookie, verifyTx, type OidcTx, type OidcUser } from "../auth/oidc.ts";
import { OIDC_CALLBACK_PATH } from "../config.ts";
import type { AppEnv, Ctx, Deps } from "../http.ts";
import { isHttps, requestHost } from "../http.ts";
import { readCookies } from "../session.ts";
import { currentSession, oidcHere, signedOutLock, startSession } from "./auth.ts";

const back = (c: Ctx, error?: OidcError["code"]) => c.redirect(error ? `/?oidc_error=${error}` : "/", 303);

export function oidcRoutes(deps: Deps, kit: AuthKit, refusals: RefusalBudget | null) {
  const { config } = deps;
  const app = new Hono<AppEnv>();
  const oidc = kit.oidc;
  if (!oidc || !config.oidc) return app;
  const cfg = config.oidc;

  /** The redirect URI for this request: OIDC_REDIRECT_URI, or derived from the address in use. */
  const redirectUri = (c: Ctx): string => {
    if (cfg.redirectUri) return cfg.redirectUri.href;
    // APP_ALLOWED_HOSTS is set (config.ts) and the global check already passed this host.
    const host = requestHost(c.req.header(), c.env?.incoming, config.trustedProxies) ?? "";
    const scheme = isHttps(c.env?.incoming, config.trustedProxies) ? "https" : "http";
    return `${scheme}://${host}${OIDC_CALLBACK_PATH}`;
  };

  /** The activity log line for an OIDC sign-in or unlock (the middleware skips GETs). */
  const record = (c: Ctx, action: "signin" | "unlock", ok: boolean, user: OidcUser | undefined, error?: string, setCookie?: string) => {
    const activity = deps.activity;
    if (!activity) return;
    const ua = c.req.header("user-agent");
    // A new sign-in is named by the session it just started, the first pair of its Set-Cookie.
    const who = whoFromHeaders(config.sessionKey, setCookie ? setCookie.split(";")[0] : c.req.header("cookie"), ua);
    const shown = capValue(user?.email ?? user?.name ?? user?.sub, 120);
    const to = ok ? activity : (refusals ?? activity);
    to.record({
      kind: "auth",
      action,
      ok,
      ...(ok ? {} : { error: capValue(error, 200) as string | undefined }),
      ip: requestIp(c, config),
      ...who,
      fields: { method: "oidc", ...(shown !== undefined ? { user: shown } : {}) },
    });
  };

  app.get("/start", async (c) => {
    const purpose = c.req.query("purpose") === "unlock" ? "unlock" : "signin";
    // OIDC_REDIRECT_URI names one address: the flow has to start there, where its cookie lives.
    if (!oidcHere(c, config)) {
      if (purpose === "unlock") return back(c, "failed");
      return c.redirect(`${cfg.redirectUri!.origin}/api/auth/oidc/start`, 302);
    }
    const session = currentSession(c, kit);
    if (purpose === "unlock" && !session) return back(c, "expired");
    // A device with the app lock on asks for a fresh login for a sign-in too: otherwise a
    // locked phone would get a new, unlocked session from the provider's live SSO session.
    // Signing out first, or coming here from another site (which leaves the Strict session
    // cookie out), changes nothing: the lock is in `pp_lock` too.
    const lock = session ? session.lock : signedOutLock(c, config.sessionKey);
    // So does a browser without either while some device has the lock on: it may be that
    // device with its cookies deleted.
    const fresh = purpose === "unlock" || !!lock || kit.sessions.lockInUse();
    const tx: OidcTx = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
      redirectUri: redirectUri(c),
      purpose,
      iat: Math.floor(Date.now() / 1000),
      ...(fresh ? { fresh: true } : {}),
      ...(lock ? { lock } : {}),
      ...(purpose === "unlock" ? { sid: session!.sid } : {}),
      ...(purpose === "unlock" && session?.method === "oidc" && session.sub ? { sub: session.sub } : {}),
    };
    let url: URL;
    try {
      url = await oidc.authorizationUrl(tx, fresh);
    } catch (e) {
      console.warn(logSafe((e as Error).message));
      return back(c, "unavailable");
    }
    c.header("Set-Cookie", txCookie(signTx(config.sessionKey, tx), isHttps(c.env?.incoming, config.trustedProxies)), { append: true });
    return c.redirect(url.href, 302);
  });

  app.get("/callback", async (c) => {
    const secure = isHttps(c.env?.incoming, config.trustedProxies);
    const query = new URL(c.req.url).searchParams;
    // A sibling subdomain can put a cookie of its own in front: the one this answer is for counts.
    const sent = readCookies(c.req.header("cookie"), TX_COOKIE).map((v) => verifyTx(config.sessionKey, v)).filter((t) => t !== null);
    const tx = sent.find((t) => t.state === query.get("state")) ?? sent[0];
    // Single use: the transaction cookie goes whatever happens next.
    c.header("Set-Cookie", txCookie("", secure, 0), { append: true });
    const purpose = tx?.purpose ?? "signin";
    let user: OidcUser | undefined;
    try {
      if (!tx || query.get("state") !== tx.state) throw new OidcError("expired", "The sign-in took too long or was started in another browser");
      user = await oidc.finish(tx, query, tx.fresh === true);
      const refusal = accessRefusal(cfg, user);
      if (refusal) throw new OidcError("denied", refusal, user);
      const owner = identityOf(cfg, user);
      const ownerAt = kit.sessions.stamp();
      confirmOwner(kit, owner, ownerAt);
      if (tx.purpose === "unlock") {
        // The session cookie does not come with this request (see auth/oidc.ts): the signed
        // transaction says which session asked, and which subject it signed in as.
        if (!tx.sid) throw new OidcError("expired", "This is not a session that asked to unlock", user);
        if (tx.sub !== undefined && tx.sub !== user.sub) throw new OidcError("denied", "Unlock with the account this session signed in with", user);
        kit.lock.verify(tx.sid);
        record(c, "unlock", true, user);
        return back(c);
      }
      // Without this, the provider's live session would count as a fresh check. A provider
      // that sends no auth_time cannot be asked.
      const loggedIn = user.authTime !== undefined && Date.now() - user.authTime * 1000 < REVERIFY_MS;
      // Started before the app lock was turned on, so nothing asked for a fresh login. The next try does.
      if (!tx.fresh && !loggedIn && (kit.sessions.lockInUse() || signedOutLock(c, config.sessionKey)))
        throw new OidcError("expired", "The app lock was turned on meanwhile: sign in again", user);
      const recent = tx.fresh === true || loggedIn || user.authTime === undefined;
      const extra = { sub: user.sub, ...(user.email ? { email: user.email } : {}), owner, ownerAt };
      const cookie = startSession(c, kit, "oidc", extra, tx.lock, recent);
      record(c, "signin", true, user, undefined, cookie);
      return back(c);
    } catch (e) {
      const err = e instanceof OidcError ? e : new OidcError("failed", (e as Error).message);
      console.warn(`OIDC ${purpose} refused: ${logSafe(err.message)}`);
      // Without the transaction cookie this is no sign-in of ours, only a request anyone can send.
      if (tx) record(c, purpose, false, err.user ?? user, err.message);
      return back(c, err.code);
    }
  });

  return app;
}
