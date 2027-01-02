import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { SSH_TARGET, WOL_ENV, wolFromEnv, wolFromFile, type WolConfig } from "./wol.ts";

/** One Proxmox VE install (a single node or a whole cluster) with its own API token. */
export interface HostConfig {
  /** Stable id used in `X-PocketPVE-Host` and `?host=`; `default` for the env host. */
  id: string;
  /** Shown in the app's host switcher. */
  name: string;
  pveUrl: URL;
  tokenId: string;
  tokenSecret: string;
  ca: string | null;
  fingerprint: string | null;
  insecure: boolean;
  protectedVmids: number[];
  /** `user@host` for the node shell and the sensors, both over SSH. */
  sshTarget: string | null;
  sshPort: number | null;
  /** Wake-on-LAN (`wol` / WOL_*), or null. */
  wol: WolConfig | null;
}

/** OpenID Connect sign-in (OIDC_*). */
export interface OidcConfig {
  /** The provider's issuer URL, exactly as its discovery document names it. */
  issuer: URL;
  clientId: string;
  /** Null for a public client (PKCE only). */
  clientSecret: string | null;
  /** OIDC_REDIRECT_URI; null means `<origin>/api/auth/oidc/callback` of the address in use
   *  (which must then be listed in APP_ALLOWED_HOSTS). */
  redirectUri: URL | null;
  scopes: string;
  /** Shown on the button: "Sign in with <name>". */
  name: string;
  /** Who may sign in: any one rule that matches lets a user in. At least one is set. */
  allowedSubjects: string[];
  /** Lower case; matched only when the provider says the address is verified. */
  allowedEmails: string[];
  allowedGroups: string[];
  groupsClaim: string;
}

export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";

export interface Config {
  /** At least one; the first is used when a request names no host. */
  hosts: HostConfig[];
  appPassword: string;
  /** Signs session cookies: derived from SESSION_SECRET and APP_PASSWORD, so changing either logs every session out. */
  sessionKey: string;
  port: number;
  host: string;
  readOnly: boolean;
  /** ALLOW_ACCESS_WRITES: let writes under PVE `access/` (users, tokens, ACLs) through the proxy. */
  allowAccessWrites: boolean;
  /** Lower-case `Host` values the app answers to; empty means any. */
  allowedHosts: string[];
  /** TRUSTED_PROXIES: reverse-proxy addresses whose X-Forwarded-For is believed (loopback always is). */
  trustedProxies: string[];
  /** Directory of the built frontend; null means `dist/` next to the server. */
  staticDir: string | null;
  /** DATA_DIR: writable directory for alerts.json (push, alert settings) and auth.json (passkeys, TOTP). */
  dataDir: string;
  /** VAPID_SUBJECT: contact URL sent to push services (https: or mailto:). */
  vapidSubject: string;
  /** AUTH_REQUIRE_2FA: once a passkey or TOTP exists, the password alone no longer signs in. */
  require2fa: boolean;
  /** ACTIVITY_LOG: record what is done through PocketPVE in DATA_DIR/activity.jsonl (on unless 0). */
  activityLog: boolean;
  /** OpenID Connect sign-in, or null when OIDC_ISSUER is not set. */
  oidc: OidcConfig | null;
  /** OIDC_ONLY: the password no longer signs in (or unlocks); OIDC and passkeys still do. */
  oidcOnly: boolean;
}

export class ConfigError extends Error {}

/**
 * A switch: 1, true, yes or on, or 0, false, no or off. Anything else stops the start: read as
 * "off", a `READ_ONLY="1"` whose quotes `docker run --env-file` keeps would turn a guard off unseen.
 */
function readSwitch(env: Record<string, string | undefined>, name: string, unset: boolean, problems: string[]): boolean {
  const v = env[name]?.trim() ?? "";
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (v && !/^(0|false|no|off)$/i.test(v)) problems.push(`${name} must be 1 (on) or 0 (off), without quotes or a comment behind it`);
  return v ? false : unset;
}

/**
 * A proxy address spelled the way Node names the peer of a connection: an IPv6 address in its
 * short form, an IPv4-mapped one as IPv4. One with a zone (fe80::1%eth0) stays as it is.
 */
function peerSpelling(ip: string): string {
  const plain = ip.replace(/^::ffff:(?=\d+\.)/, "");
  return isIP(plain) === 6 && !plain.includes("%") ? new URL(`http://[${plain}]/`).hostname.slice(1, -1) : plain;
}

/** Normalises `AA:BB:..`, `aabb..` or `sha256:...` to 64 upper-case hex chars. */
export function normalizeFingerprint(raw: string): string | null {
  const hex = raw.trim().replace(/^sha-?256[:=\s]/i, "").replace(/[:\s]/g, "").toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : null;
}

export const MIN_PASSWORD = 12;
export const MIN_SECRET = 32;

/**
 * The cookie signing key. Binding it to the password and to the sign-in policy makes a change
 * of either revoke every session: someone no longer allowed in must not stay signed in.
 */
export function deriveSessionKey(sessionSecret: string, appPassword: string, policy = ""): string {
  return createHmac("sha256", sessionSecret).update(`pocketpve-session\0${appPassword}${policy && `\0${policy}`}`).digest("hex");
}

/**
 * Who may sign in and how, in one spelling whatever the order of the lists. Empty when none of
 * those settings is used, so that the key of a password-only install stays what it was.
 */
function signInPolicy(oidc: OidcConfig | null, oidcOnly: boolean, require2fa: boolean): string {
  if (!oidc && !require2fa) return "";
  const set = (l: string[]) => [...new Set(l)].sort();
  const rules = oidc && {
    issuer: oidc.issuer.href,
    clientId: oidc.clientId,
    subjects: set(oidc.allowedSubjects),
    emails: set(oidc.allowedEmails),
    groups: set(oidc.allowedGroups),
    groupsClaim: oidc.groupsClaim,
  };
  return JSON.stringify({ oidc: rules, oidcOnly, require2fa });
}

/** Per-host environment variables; with HOSTS_FILE they belong in the file. */
const HOST_ENV = ["PVE_URL", "PVE_TOKEN_ID", "PVE_TOKEN_SECRET", "PVE_CA_FILE", "PVE_FINGERPRINT", "PVE_INSECURE", "SSH_TARGET", "SSH_PORT", "PROTECTED_VMIDS", ...WOL_ENV];

interface RawHost {
  id: string;
  name?: string | undefined;
  url: string;
  tokenId: string;
  tokenSecret: string;
  caFile?: string | undefined;
  fingerprint?: string | undefined;
  insecure: boolean;
  sshTarget?: string | undefined;
  sshPort?: string | undefined;
  protectedVmids: string[];
  wol?: WolConfig | null;
}

/** How a host's settings are called in error messages: env variables, or keys in the hosts file. */
const ENV_NAMES = {
  url: "PVE_URL",
  tokenId: "PVE_TOKEN_ID",
  tokenSecret: "PVE_TOKEN_SECRET",
  caFile: "PVE_CA_FILE",
  fingerprint: "PVE_FINGERPRINT",
  sshTarget: "SSH_TARGET",
  sshPort: "SSH_PORT",
  protectedVmids: "PROTECTED_VMIDS",
};
type Names = typeof ENV_NAMES;

/** Validates one host. Messages name the setting, never a secret value. */
function checkHost(raw: RawHost, n: Names, problems: string[]): HostConfig {
  let pveUrl = new URL("https://invalid.invalid");
  if (!raw.url) problems.push(`${n.url} is required`);
  else {
    try {
      pveUrl = new URL(raw.url);
      if (pveUrl.protocol !== "https:") problems.push(`${n.url} must be an https:// URL`);
      if (pveUrl.pathname !== "/" || pveUrl.search || pveUrl.username)
        problems.push(`${n.url} must be just scheme, host and port (e.g. https://proxmox.example:8006)`);
    } catch {
      problems.push(`${n.url} is not a valid URL`);
    }
  }

  if (!raw.tokenId) problems.push(`${n.tokenId} is required`);
  else if (!/^[^\s!=]+@[^\s!=]+![^\s!=]+$/.test(raw.tokenId))
    problems.push(`${n.tokenId} must look like user@realm!tokenname`);
  if (!raw.tokenSecret) problems.push(`${n.tokenSecret} is required`);

  let ca: string | null = null;
  if (raw.caFile) {
    try {
      ca = readFileSync(raw.caFile, "utf8");
      if (!ca.includes("BEGIN CERTIFICATE")) problems.push(`${n.caFile} ${raw.caFile} is not a PEM certificate`);
    } catch (e) {
      problems.push(`${n.caFile} ${raw.caFile} cannot be read: ${(e as Error).message}`);
    }
  }

  let fingerprint: string | null = null;
  if (raw.fingerprint) {
    fingerprint = normalizeFingerprint(raw.fingerprint);
    if (!fingerprint) problems.push(`${n.fingerprint} must be a SHA-256 certificate fingerprint (64 hex digits)`);
  }

  const protectedVmids: number[] = [];
  for (const part of raw.protectedVmids) {
    if (/^\d+$/.test(part)) protectedVmids.push(Number(part));
    else problems.push(`${n.protectedVmids} contains "${part}", which is not a VMID`);
  }

  // The value becomes an ssh argument: a plain user@host that can never be read as an option.
  const sshTarget = raw.sshTarget || null;
  if (sshTarget && !SSH_TARGET.test(sshTarget))
    problems.push(`${n.sshTarget} must look like user@host (letters, digits, dot, dash and underscore only)`);
  let sshPort: number | null = null;
  if (raw.sshPort) {
    sshPort = /^\d{1,5}$/.test(raw.sshPort) ? Number(raw.sshPort) : Number.NaN;
    if (!(sshPort >= 1 && sshPort <= 65535)) problems.push(`${n.sshPort} must be a number between 1 and 65535`);
  }

  return {
    id: raw.id,
    name: raw.name || pveUrl.hostname,
    pveUrl,
    tokenId: raw.tokenId,
    tokenSecret: raw.tokenSecret,
    ca,
    fingerprint,
    insecure: raw.insecure,
    protectedVmids,
    sshTarget,
    sshPort,
    wol: raw.wol ?? null,
  };
}

export const HOST_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_HOSTS = 32;
const HOST_KEYS = new Set(["id", "name", "url", "tokenId", "tokenSecret", "caFile", "fingerprint", "insecure", "sshTarget", "sshPort", "protectedVmids", "wol"]);

/** Where in a JSON text a parse error is, without quoting the text (it holds token secrets). */
function jsonErrorAt(text: string, e: unknown): string {
  const m = /position (\d+)/.exec(e instanceof Error ? e.message : "");
  if (!m) return "";
  const before = text.slice(0, Number(m[1]));
  const line = before.split("\n").length;
  return ` (line ${line}, column ${before.length - before.lastIndexOf("\n")})`;
}

/**
 * HOSTS_FILE: a JSON array of `{ id, name?, url, tokenId, tokenSecret, caFile?, fingerprint?,
 * insecure?, sshTarget?, sshPort?, protectedVmids?, wol? }`. A relative `caFile` is relative to the file.
 */
export function loadHostsFile(path: string, problems: string[]): HostConfig[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    problems.push(`HOSTS_FILE ${path} cannot be read: ${(e as Error).message}`);
    return [];
  }
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch (e) {
    // JSON.parse's own message quotes the input, which may be a token secret.
    problems.push(`HOSTS_FILE ${path} is not valid JSON${jsonErrorAt(text, e)}`);
    return [];
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_HOSTS) {
    problems.push(`HOSTS_FILE ${path} must be a JSON array of 1 to ${MAX_HOSTS} hosts`);
    return [];
  }

  const hosts: HostConfig[] = [];
  const seen = new Set<string>();
  list.forEach((entry: unknown, i) => {
    const where = `HOSTS_FILE entry ${i + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${where} must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id : "";
    const label = HOST_ID.test(id) ? `HOSTS_FILE host "${id}"` : where;
    if (!HOST_ID.test(id)) problems.push(`${where}: id must be 1-32 lower-case letters, digits, "-" or "_", starting with a letter or digit`);
    else if (seen.has(id)) problems.push(`${label} is listed twice`);
    seen.add(id);
    // A misspelt key (say "protectedVmid") would otherwise drop a setting without a word.
    for (const key of Object.keys(e)) if (!HOST_KEYS.has(key)) problems.push(`${label}: unknown key "${key}"`);

    const str = (key: string): string | undefined => {
      const v = e[key];
      if (v === undefined || v === null || v === "") return undefined;
      if (typeof v === "number" && key === "sshPort") return String(v);
      if (typeof v !== "string") {
        problems.push(`${label}: ${key} must be a string`);
        return undefined;
      }
      return v.trim();
    };
    const name = str("name");
    if (name !== undefined && (name.length > 64 || /[\x00-\x1f\x7f]/.test(name))) problems.push(`${label}: name must be at most 64 printable characters`);
    if (e.insecure !== undefined && typeof e.insecure !== "boolean") problems.push(`${label}: insecure must be true or false`);
    let vmids: string[] = [];
    if (e.protectedVmids !== undefined) {
      if (Array.isArray(e.protectedVmids) && e.protectedVmids.every((v) => typeof v === "number" || typeof v === "string"))
        vmids = e.protectedVmids.map((v) => String(v).trim());
      else problems.push(`${label}: protectedVmids must be a list of VMIDs`);
    }
    const caFile = str("caFile");

    hosts.push(
      checkHost(
        {
          id,
          name,
          url: str("url") ?? "",
          tokenId: str("tokenId") ?? "",
          tokenSecret: str("tokenSecret") ?? "",
          caFile: caFile && resolve(dirname(path), caFile),
          fingerprint: str("fingerprint"),
          insecure: e.insecure === true,
          sshTarget: str("sshTarget"),
          sshPort: str("sshPort"),
          protectedVmids: vmids,
          wol: wolFromFile(e.wol, label, problems),
        },
        Object.fromEntries(Object.keys(ENV_NAMES).map((key) => [key, `${label}: ${key}`])) as Names,
        problems,
      ),
    );
  });
  return hosts;
}

const isLoopbackName = (name: string) => name === "localhost" || name === "127.0.0.1" || name === "[::1]" || name.endsWith(".localhost");
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** OIDC_*: null when OIDC_ISSUER is empty. An open OIDC (no access rule) is refused. */
export function loadOidc(get: (name: string) => string | undefined, allowedHosts: readonly string[], problems: string[]): OidcConfig | null {
  const raw = get("OIDC_ISSUER");
  if (!raw) {
    const stray = ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_REDIRECT_URI", "OIDC_ALLOWED_SUBJECTS", "OIDC_ALLOWED_EMAILS", "OIDC_ALLOWED_GROUPS"].filter((n) => get(n));
    if (stray.length) problems.push(`${stray.join(", ")} ${stray.length > 1 ? "are" : "is"} set but OIDC_ISSUER is not`);
    return null;
  }
  let issuer = new URL("https://invalid.invalid");
  try {
    issuer = new URL(raw);
    // Plain http only for a provider on this machine (tests, a local IdP during setup).
    if (issuer.protocol !== "https:" && !(issuer.protocol === "http:" && isLoopbackName(issuer.hostname)))
      problems.push("OIDC_ISSUER must be an https:// URL");
    if (issuer.search || issuer.hash || issuer.username) problems.push("OIDC_ISSUER must not have a query, fragment or user name");
  } catch {
    problems.push("OIDC_ISSUER is not a valid URL");
  }
  const clientId = get("OIDC_CLIENT_ID") ?? "";
  if (!clientId) problems.push("OIDC_CLIENT_ID is required with OIDC_ISSUER");

  let redirectUri: URL | null = null;
  const rawRedirect = get("OIDC_REDIRECT_URI");
  if (rawRedirect) {
    try {
      redirectUri = new URL(rawRedirect);
      if (redirectUri.pathname !== OIDC_CALLBACK_PATH || redirectUri.search || redirectUri.hash)
        problems.push(`OIDC_REDIRECT_URI must end in ${OIDC_CALLBACK_PATH}, e.g. https://pocketpve.example.dev${OIDC_CALLBACK_PATH}`);
      if (redirectUri.protocol !== "https:" && !(redirectUri.protocol === "http:" && isLoopbackName(redirectUri.hostname)))
        problems.push("OIDC_REDIRECT_URI must be https:// (http only on localhost)");
    } catch {
      problems.push("OIDC_REDIRECT_URI is not a valid URL");
    }
  } else if (allowedHosts.length === 0) {
    // The callback address would come from the Host header, which anyone can set.
    problems.push("OIDC needs OIDC_REDIRECT_URI, or APP_ALLOWED_HOSTS so the redirect URI can be derived from the address in use");
  }

  const allowedSubjects = list(get("OIDC_ALLOWED_SUBJECTS"));
  const allowedEmails = list(get("OIDC_ALLOWED_EMAILS")).map((e) => e.toLowerCase());
  const allowedGroups = list(get("OIDC_ALLOWED_GROUPS"));
  if (!allowedSubjects.length && !allowedEmails.length && !allowedGroups.length)
    problems.push("OIDC needs at least one of OIDC_ALLOWED_SUBJECTS, OIDC_ALLOWED_EMAILS or OIDC_ALLOWED_GROUPS: without one, every user of the provider could sign in");
  for (const e of allowedEmails) if (!/^[^\s@]+@[^\s@]+$/.test(e)) problems.push(`OIDC_ALLOWED_EMAILS contains "${e}", which is not an e-mail address`);
  const groupsClaim = get("OIDC_GROUPS_CLAIM") ?? "groups";
  if (!/^[A-Za-z0-9_:./-]{1,100}$/.test(groupsClaim)) problems.push("OIDC_GROUPS_CLAIM must be a claim name");
  const scopes = (get("OIDC_SCOPES") ?? "openid profile email").split(/[\s,]+/).filter(Boolean);
  if (!scopes.includes("openid")) problems.push("OIDC_SCOPES must include openid");
  const name = get("OIDC_NAME") ?? issuer.hostname;
  if (name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) problems.push("OIDC_NAME must be at most 40 printable characters");

  return {
    issuer,
    clientId,
    clientSecret: get("OIDC_CLIENT_SECRET") ?? null,
    redirectUri,
    scopes: scopes.join(" "),
    name,
    allowedSubjects,
    allowedEmails,
    allowedGroups,
    groupsClaim,
  };
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() || undefined;
  const flag = (name: string, unset = false) => readSwitch(env, name, unset, problems);
  const need = (name: string) => {
    const v = get(name);
    if (!v) problems.push(`${name} is required`);
    return v ?? "";
  };

  const hostsFile = get("HOSTS_FILE");
  let hosts: HostConfig[];
  if (hostsFile) {
    // Settings that exist per host must come from one place: a PROTECTED_VMIDS that was
    // quietly ignored would leave guests unprotected.
    const clashing = HOST_ENV.filter((name) => get(name) !== undefined);
    if (clashing.length)
      problems.push(`HOSTS_FILE is set, so ${clashing.join(", ")} must be empty: put them in the hosts file instead`);
    hosts = loadHostsFile(hostsFile, problems);
  } else {
    hosts = [
      checkHost(
        {
          id: "default",
          url: get("PVE_URL") ?? "",
          tokenId: get("PVE_TOKEN_ID") ?? "",
          tokenSecret: get("PVE_TOKEN_SECRET") ?? "",
          caFile: get("PVE_CA_FILE"),
          fingerprint: get("PVE_FINGERPRINT"),
          insecure: flag("PVE_INSECURE"),
          sshTarget: get("SSH_TARGET"),
          sshPort: get("SSH_PORT"),
          protectedVmids: (get("PROTECTED_VMIDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          wol: wolFromEnv(get, problems),
        },
        ENV_NAMES,
        problems,
      ),
    ];
  }

  const appPassword = need("APP_PASSWORD");
  const sessionSecret = need("SESSION_SECRET");
  if (appPassword && appPassword.length < MIN_PASSWORD)
    problems.push(`APP_PASSWORD must be at least ${MIN_PASSWORD} characters (it is the only thing between the network and your Proxmox host)`);
  if (sessionSecret && (sessionSecret.length < MIN_SECRET || new Set(sessionSecret).size < 8))
    problems.push(`SESSION_SECRET must be at least ${MIN_SECRET} random characters (try: openssl rand -hex 32)`);
  if (sessionSecret && sessionSecret === appPassword) problems.push("SESSION_SECRET must not be the same as APP_PASSWORD");

  const port = Number(get("PORT") ?? "8600");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT must be a number between 1 and 65535");

  const allowedHosts: string[] = [];
  for (const part of (get("APP_ALLOWED_HOSTS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:\d{1,5})?$/.test(part)) allowedHosts.push(part);
    else problems.push(`APP_ALLOWED_HOSTS contains "${part}", which is not a host or host:port`);
  }

  const trustedProxies: string[] = [];
  for (const part of (get("TRUSTED_PROXIES") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (isIP(part)) trustedProxies.push(peerSpelling(part));
    else problems.push(`TRUSTED_PROXIES contains "${part}", which is not an IP address`);
  }

  const vapidSubject = get("VAPID_SUBJECT") ?? "https://github.com/ibnuh/pocketpve";
  if (!/^(https:\/\/[^\s/]+[^\s]*|mailto:[^\s@]+@[^\s@]+)$/.test(vapidSubject) || /^https:\/\/localhost\b/i.test(vapidSubject))
    problems.push("VAPID_SUBJECT must be an https:// URL or a mailto: address (not localhost)");

  const oidc = loadOidc(get, allowedHosts, problems);
  const oidcOnly = flag("OIDC_ONLY");
  if (oidcOnly && !oidc) problems.push("OIDC_ONLY=1 needs OIDC_ISSUER (and the other OIDC_* settings)");

  const require2fa = flag("AUTH_REQUIRE_2FA");

  const readOnly = flag("READ_ONLY");
  const allowAccessWrites = flag("ALLOW_ACCESS_WRITES");
  const activityLog = flag("ACTIVITY_LOG", true);

  if (problems.length) throw new ConfigError(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);

  return {
    hosts,
    appPassword,
    sessionKey: deriveSessionKey(sessionSecret, appPassword, signInPolicy(oidc, oidcOnly, require2fa)),
    port,
    host: get("HOST") ?? "127.0.0.1",
    readOnly,
    allowAccessWrites,
    allowedHosts,
    trustedProxies,
    staticDir: get("STATIC_DIR") ?? null,
    dataDir: get("DATA_DIR") ?? "./data",
    vapidSubject,
    require2fa,
    activityLog,
    oidc,
    oidcOnly,
  };
}
