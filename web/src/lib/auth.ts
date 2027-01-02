/** Sign-in with a passkey or a two-factor code, and the Settings > Security API (docs/app-api.md). */
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { useQuery } from "@tanstack/react-query";
import { ApiError, app } from "./api.ts";

type WebAuthn = typeof import("@simplewebauthn/browser");
let webauthnModule: Promise<WebAuthn> | undefined;
let webauthnLoaded: WebAuthn | undefined;
/** @simplewebauthn/browser, loaded on first use (only passkey screens need it). Screens that
 *  offer a passkey call this when they mount, so the ceremony does not wait for the download. */
export function loadWebAuthn(): Promise<WebAuthn> {
  webauthnModule ??= import("@simplewebauthn/browser").then((w) => (webauthnLoaded = w)).catch((e: unknown) => {
    webauthnModule = undefined; // let a later call try again (offline, stale deploy)
    throw e;
  });
  return webauthnModule;
}

export type AuthMethod = "password" | "password+2fa" | "passkey" | "oidc";
export type PasswordLogin = "password" | "password+totp" | "refused";

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  rpId: string;
  origin: string;
  backedUp: boolean;
}

export interface SecurityState {
  /** Host name of this page: passkeys made for another one do not work here. */
  rpId: string | null;
  method: AuthMethod;
  require2fa: boolean;
  passwordLogin: PasswordLogin;
  passkeys: Passkey[];
  totp: { enabled: boolean; enabledAt: number | null; recoveryCodesLeft: number };
  /** OIDC subject or e-mail of this session, when it signed in with OIDC. */
  user?: string | null;
  oidc?: OidcStatus | null;
}

export interface OidcStatus {
  name: string;
  issuer: string;
  clientId: string;
  publicClient: boolean;
  /** The redirect URI for this address, to register at the provider. */
  redirectUri: string;
  scopes: string;
  rules: { subjects: number; emails: number; groups: string[]; groupsClaim: string };
  /** OIDC_ONLY: the password does not sign in. */
  only: boolean;
}

/** Sign in (or unlock) with OIDC: a full-page navigation to the provider and back. */
export function startOidc(purpose: "signin" | "unlock" = "signin"): void {
  window.location.assign(purpose === "unlock" ? "/api/auth/oidc/start?purpose=unlock" : "/api/auth/oidc/start");
}

/**
 * Runs `fn` when this page is shown again from the browser's back/forward cache: it comes back
 * as it was left, so a button that started a navigation would still be busy. Returns the undo.
 */
export function onPageRestored(fn: () => void, target: EventTarget = window): () => void {
  const show = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) fn();
  };
  target.addEventListener("pageshow", show);
  return () => target.removeEventListener("pageshow", show);
}

const OIDC_ERRORS: Record<string, string> = {
  denied: "This account is not allowed to use PocketPVE.",
  failed: "The sign-in with your identity provider could not be verified. Try again.",
  unavailable: "The identity provider cannot be reached. Try again later.",
  expired: "The sign-in took too long. Try again.",
};

/**
 * The error an OIDC round trip came back with (`/?oidc_error=`), once: it is taken off the
 * address so a reload does not show it again.
 */
export function takeOidcError(): string | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("oidc_error");
  if (code === null) return null;
  url.searchParams.delete("oidc_error");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return Object.hasOwn(OIDC_ERRORS, code) ? OIDC_ERRORS[code]! : OIDC_ERRORS.failed!;
}

export interface LoginResult {
  ok: boolean;
  /** The password was right and a TOTP or recovery code is needed too. */
  need?: "totp";
  recoveryCodesLeft?: number;
}

export const securityKey = ["security"] as const;

export function useSecurity() {
  return useQuery({ queryKey: securityKey, queryFn: ({ signal }) => app.get<SecurityState>("security", signal) });
}

/** Same test as simplewebauthn's browserSupportsWebAuthn(), without loading the library. */
export const passkeysSupported = (): boolean =>
  window.isSecureContext && globalThis.PublicKeyCredential !== undefined && typeof globalThis.PublicKeyCredential === "function";
export const passkeyAutofillSupported = (): Promise<boolean> =>
  passkeysSupported()
    ? loadWebAuthn()
        .then((w) => w.browserSupportsWebAuthnAutofill())
        .catch(() => false)
    : Promise.resolve(false);

export const loginWithPassword = (password: string, code?: string) =>
  app.post<LoginResult>("auth/login", code ? { password, code } : { password }, { noAuthRedirect: true });

/** Signs in with a passkey, through the browser's dialog. */
export async function loginWithPasskey(): Promise<void> {
  const [optionsJSON, { startAuthentication }] = await Promise.all([passkeyLoginOptions(), loadWebAuthn()]);
  const response = await startAuthentication({ optionsJSON });
  await app.post("auth/passkey/login", { response }, { noAuthRedirect: true });
}

export const passkeyLoginOptions = () =>
  app.post<PublicKeyCredentialRequestOptionsJSON>("auth/passkey/options", {}, { noAuthRedirect: true });

/**
 * The autofill variant, in two steps: `null` when no request could be started (server
 * unreachable, address that cannot carry a passkey), which the login screen ignores;
 * otherwise `done`, which settles once the user picked a passkey and it was checked.
 */
export async function startPasskeyAutofill(): Promise<{ done: Promise<void> } | null> {
  const [optionsJSON, webauthn] = await Promise.all([passkeyLoginOptions().catch(() => null), loadWebAuthn().catch(() => null)]);
  if (!optionsJSON || !webauthn) return null;
  const { startAuthentication } = webauthn;
  // Wrapped in an object: an async function would otherwise wait for the inner promise.
  const done = startAuthentication({ optionsJSON, useBrowserAutofill: true }).then(async (response) => {
    await app.post("auth/passkey/login", { response }, { noAuthRedirect: true });
  });
  return { done };
}

/** Stops a pending passkey request (the autofill one), e.g. when the login screen goes away. */
export const cancelPasskeyRequest = (): void => {
  // Synchronous, as before; nothing can be pending before the library has loaded.
  webauthnLoaded?.WebAuthnAbortService.cancelCeremony();
};

export async function addPasskey(password: string, name: string): Promise<Passkey> {
  const [optionsJSON, { startRegistration }] = await Promise.all([
    app.post<PublicKeyCredentialCreationOptionsJSON>("security/passkeys/options", { password }),
    loadWebAuthn(),
  ]);
  const response = await startRegistration({ optionsJSON });
  return app.post<Passkey>("security/passkeys", { response, name });
}

export const renamePasskey = (id: string, name: string) => app.post(`security/passkeys/${encodeURIComponent(id)}/rename`, { name });
/** Needs the password (or a recent verification; OIDC-only servers send none). */
export const removePasskey = (id: string, password?: string) =>
  app.post(`security/passkeys/${encodeURIComponent(id)}/delete`, password !== undefined ? { password } : undefined);

/** This browser's push endpoint, when it has notifications on. */
async function pushEndpoint(): Promise<string | undefined> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration("/");
    return (await reg?.pushManager.getSubscription())?.endpoint;
  } catch {
    return undefined;
  }
}

/**
 * Every other phone and browser has to sign in again, and loses its notifications; this one gets
 * a new session cookie and names its push endpoint to keep its own.
 */
export const signOutOthers = async (password: string) => app.post("security/sign-out-others", { password, endpoint: await pushEndpoint() });

export const startTotp = (password: string) => app.post<{ secret: string; uri: string }>("security/totp/setup", { password });
export const enableTotp = (code: string) => app.post<{ recoveryCodes: string[] }>("security/totp/enable", { code });
export const disableTotp = (password: string) => app.post("security/totp/disable", { password });
export const newRecoveryCodes = (password: string) => app.post<{ recoveryCodes: string[] }>("security/totp/recovery-codes", { password });

/** What turning the authenticator codes off means on this server, for the confirmation. */
export function totpOffMessage(s: Pick<SecurityState, "require2fa" | "passkeys" | "rpId" | "oidc">): string {
  const rest = "The recovery codes stop working. Signed-in sessions stay signed in.";
  // OIDC_ONLY: the password does not sign in either way.
  if (s.oidc?.only) return rest;
  // AUTH_REQUIRE_2FA with a passkey left: the password alone does not come back.
  if (s.require2fa && s.passkeys.length > 0) {
    const elsewhere = s.passkeys.some((p) => p.rpId === s.rpId) ? "" : " None of yours works on this address: add one here first.";
    return `AUTH_REQUIRE_2FA is on, so without codes the password stops signing in: only a passkey will.${elsewhere} ${rest}`;
  }
  return `Signing in with the password will no longer ask for a code. ${rest}`;
}

/**
 * What to say where the password is off and nothing else on the screen may work: the server
 * refuses it (OIDC_ONLY, AUTH_REQUIRE_2FA) and a passkey only works at the address it was added
 * at. `passkey`: the screen has a passkey button. `unknown`: the server has not said yet.
 */
export function noPasswordHint(screen: "sign-in" | "unlock", can: { password: boolean; passkey: boolean; oidc: object | null; unknown?: boolean }): string | null {
  if (can.password || can.oidc || can.unknown) return null;
  if (screen === "unlock")
    return can.passkey ? null : "Nothing can unlock it at this address. Open PocketPVE at the address you signed in at, or the one your passkey was added at.";
  // Signed out, the server does not say whether a passkey exists for this address.
  return can.passkey
    ? "Only a passkey signs in here. If yours was added at another address, open PocketPVE there."
    : "Passkeys need HTTPS and a host name. Open PocketPVE at the address your passkey was added at.";
}

/** What the login screen says when a sign-in is refused. */
export function loginError(e: unknown, step: "password" | "code"): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return step === "code" ? "That code is not right." : "Wrong password.";
    if (e.unreachable) return "Cannot reach the PocketPVE server. Check your connection.";
    return e.message;
  }
  return "Sign in failed.";
}

/** What the lock screen says when an unlock is refused (403: the session itself is fine). */
export function unlockError(e: unknown, step: "password" | "code"): string {
  if (e instanceof ApiError) {
    if (e.status === 403 && /^Wrong (password|code)$/.test(e.message)) return step === "code" ? "That code is not right." : "Wrong password.";
    if (e.unreachable) return "Cannot reach the PocketPVE server. Check your connection.";
    return e.message;
  }
  return "Unlock failed.";
}

/**
 * Ends the session on the server. Throws when it may still be there (no answer, a server or
 * proxy error): only an answer that clears the cookie, or a 401, means signed out.
 */
export async function logout(): Promise<void> {
  try {
    await app.post("auth/logout");
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) throw e;
  }
}

/** A readable message for a failed passkey ceremony; null when the user simply cancelled. */
export function passkeyError(e: unknown): string | null {
  if (e instanceof ApiError) {
    if (e.unreachable) return "Cannot reach the PocketPVE server. Check your connection.";
    return e.message;
  }
  const err = e as { name?: string; code?: string; message?: string } | null;
  const name = err?.name;
  if (name === "AbortError" || err?.code === "ERROR_CEREMONY_ABORTED") return null;
  if (name === "NotAllowedError") return null; // dismissed, timed out, or no passkey chosen
  if (name === "InvalidStateError") return "This device already has a passkey for PocketPVE on this address.";
  if (name === "SecurityError") return "Passkeys need HTTPS and a host name (not an IP address).";
  return err?.message || "The passkey did not work.";
}

/** A short name for a new passkey, from the browser's platform. */
export function defaultPasskeyName(): string {
  const ua = navigator.userAgent;
  const platform =
    /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return platform ? `Passkey on ${platform}` : "Passkey";
}
