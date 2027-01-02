# PocketPVE app API

The browser never talks to Proxmox directly. A small Node server holds the PVE API
token, authenticates the phone with its own session, and exposes the routes below
under `/api`. In production the same server also serves the built SPA from `dist/`
(or from `STATIC_DIR`).

All JSON errors have the shape `{ "message": string, "errors"?: Record<string,string> }`.

Besides the browser session, an AI agent or bot can call a subset of these routes with an
agent token (`Authorization: Bearer ppa_…`, no cookie, no `X-Requested-With`); see
[Agent tokens](#agent-tokens) below and [agents.md](agents.md).

## Session

| Route | Notes |
|---|---|
| `POST /api/auth/login` | Body `{ "password": string, "code"?: string }` (at most 4 KiB, else `413`). `200 { ok: true }` and sets the `pp_session` cookie (HttpOnly, SameSite=Strict, `Secure` when the request arrived over HTTPS, 30 day rolling; see [OpenID Connect](#openid-connect) for the limit on its users). When TOTP is on and the password is right but `code` is missing: `200 { ok: false, need: "totp" }`, no cookie, no failure counted; send the password again with `code`, either a 6-digit TOTP code (one step of clock drift either side; each code works once) or a recovery code (dashes, spaces and case ignored; each works once). A recovery-code sign-in answers `{ ok: true, recoveryCodesLeft: number }`. `401` on a wrong password (`"Wrong password"`) or code (`"Wrong code"`). `500` when a recovery code cannot be saved as used; it is not accepted then. `403` when `AUTH_REQUIRE_2FA=1` and passkeys exist but no TOTP (checked only after a right password), and always with `OIDC_ONLY=1` (`"Password sign-in is turned off on this server (OIDC_ONLY)"`, no failure counted). `429` (with `Retry-After`) after 5 failures in 5 minutes from one client (IPv6 clients count per /64; when 10,000 clients are being tracked, new ones share one bucket). Wrong passwords, wrong codes, failed passkey sign-ins and wrong passwords re-entered in Settings all count against the same limit. Wrong TOTP codes sent with the right password are also counted across all clients: after 10 in 15 minutes every TOTP code gets `429` until the window has passed, while recovery codes, passkeys and OIDC keep working. Passwords have no such shared limit, so nobody can lock you out. |
| `POST /api/auth/passkey/options` | Body `{}`. WebAuthn `PublicKeyCredentialRequestOptionsJSON` for this host name: empty `allowCredentials` (discoverable passkeys), `userVerification: "required"`, a single-use challenge valid 2 minutes. See [Passkeys](#passkeys) for how the origin is checked. `400` when the page origin cannot carry a passkey. |
| `POST /api/auth/passkey/login` | Body `{ response: AuthenticationResponseJSON }` (at most 16 KiB). `200 { ok: true }` and the session cookie (method `passkey`; no TOTP asked). `401` when the challenge is unknown, used or expired, the passkey is not registered for this host name, the signature does not verify, or the OIDC user who added it no longer passes the access rules; counts against the login limit. |
| `POST /api/auth/logout` | Ends the session: the server remembers its id in `DATA_DIR/sessions.json` (up to 5000, each for 30 days), so a copy of the cookie stops working too, and clears the cookie. If the file cannot be written this holds until a restart. Changing `SESSION_SECRET`, `APP_PASSWORD` or a sign-in setting (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_ALLOWED_*`, `OIDC_GROUPS_CLAIM`, `OIDC_ONLY`, `AUTH_REQUIRE_2FA`) invalidates every session at the next start (the signing key is derived from them). The cookie records how it signed in (`password`, `password+2fa`, `passkey` or `oidc`, with the OIDC subject and e-mail, and the OIDC user behind it (also for a passkey that user added)), the device's app lock timeout, and a random session id; all of it is kept when the cookie rolls over. A cookie without the sign-in method or the session id is refused. A new sign-in keeps the app lock timeout of the cookie it replaces, and an OIDC sign-in from such a device asks the provider for a fresh login. Adding, removing or renaming a passkey or turning TOTP on or off never ends a session by itself, including sessions signed in with a credential that was since removed: use `POST /api/security/sign-out-others`. |
| `GET /api/auth/oidc/start` | Browser navigation, not a fetch (only with `OIDC_ISSUER`, see [OpenID Connect](#openid-connect)). Sets the `pp_oidc` transaction cookie and redirects (302) to the provider. `?purpose=unlock` unlocks or freshly verifies the current session instead, with or without an app lock (see [App lock](#app-lock)). |
| `GET /api/auth/oidc/callback` | The redirect URI. Checks everything, then sets the session cookie (method `oidc`) and redirects (303) to `/`, or to `/?oidc_error=denied\|failed\|unavailable\|expired`. Logged in the activity log, refusals too when the transaction cookie is valid. |
| `GET /api/auth/me` | Never 401. Signed out: `{ authenticated: false, login: { password: boolean, oidc: { name } \| null } }` (what the login screen offers; `password` is false with `OIDC_ONLY`, or when `AUTH_REQUIRE_2FA` refuses it, here and in `unlock`). A session whose app lock is closed: `{ authenticated: true, locked: true, lock: Lock, unlock: { passkey: boolean, password: boolean, oidc: { name } \| null } }` and nothing about the hosts. Otherwise `{ authenticated: true, locked: false, lock: Lock, session: { method, user? }, pve: { url, tokenId }, node: string \| null, protectedVmids: number[], readOnly: boolean, features: { sensors: boolean, nodeShell: "ssh" \| "pve", upgrade: boolean, ctUpdates: boolean, wol: boolean }, hosts: Host[] }` with `Host = { id, name, pve: { url, tokenId }, node, protectedVmids, features }`. `hosts` lists every Proxmox host in configuration order (see [Hosts](#hosts)); the top-level `pve`, `node`, `protectedVmids` and `features` repeat those of the first host. The server looks the node names up when it starts. `node` is `null` when the host did not answer within 0.8 s; a host that did not answer the last time is not waited for at all, and its name is looked up in the background. `nodeShell` says what `kind=node` terminals give: `"ssh"` a root shell on the host, `"pve"` the host's `login:` prompt (see Consoles). `upgrade` says whether `kind=upgrade` and `kind=ct-upgrade` terminals exist (same condition as `"ssh"`). `ctUpdates` says whether [container updates](#container-updates) can be read (`SSH_TARGET`). `wol` says whether the host has Wake-on-LAN (see [Wake-on-LAN](#wake-on-lan)). This route ignores `X-PocketPVE-Host`, so a device with a stale host id still gets the list. |

The server refuses to start when `APP_PASSWORD` is shorter than 12 characters, when
`SESSION_SECRET` is shorter than 32 characters or has fewer than 8 distinct characters, or
when the two are equal. The error names the variable, never its value.

Every other `/api` route answers `401 { message: "unauthenticated" }` without a valid
session. Every non-GET request must carry the header `X-Requested-With: pocketpve`
(CSRF guard) or it is rejected with `403`; this includes login and logout, and the
header is checked before the session. A non-GET request whose `Origin` header (when
present) does not name the `Host`/`X-Forwarded-Host` is refused with `403` as well, so a
reverse proxy must pass the original `Host` through or set `X-Forwarded-Host` (otherwise
login and every write answer `403`). The reads that make a Proxmox node connect to an address
from the request (listed under `READ_ONLY` in [Guards](#proxmox-passthrough)) need the header
too: an image or link on another service of the same domain carries the session cookie.
Request bodies under `/api` are limited to 256 KiB (`413 { message }`). Responses under `/api` are `Cache-Control: no-store`
and gzip-compressed when the client accepts it and the answer is 1 KiB or more.

Every response (the SPA included; a `304` under `/api` needs none of these) carries `Content-Security-Policy` (scripts only from the
app's own origin, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin` and
`Permissions-Policy` (camera, microphone, geolocation, payment, USB, MIDI and display capture
off; passkeys, the clipboard and fullscreen untouched). A response to a request that arrived
over HTTPS (TLS on the socket, or `X-Forwarded-Proto: https` from the proxy) also carries
`Strict-Transport-Security: max-age=31536000` (no `includeSubDomains`).

The sign-in limiter counts per client address. That is the peer address, or the last
`X-Forwarded-For` entry when the peer is loopback (tailscale serve, the Vite proxy) or listed in
`TRUSTED_PROXIES`; any other client's `X-Forwarded-For` is ignored, so it cannot be spoofed to
earn more tries. Behind a reverse proxy on another machine that is *not* in `TRUSTED_PROXIES`,
every client therefore shares the proxy's one bucket: five wrong passwords from anyone hold off
everyone for up to five minutes. List the proxy there.

With `APP_ALLOWED_HOSTS` set (comma list of `host` or `host:port`; an entry without a port
matches every port), every request, the SPA included, must carry a listed `Host`, and a
listed `X-Forwarded-Host` if that header is present. Only `/api/health` is exempt, so
container and systemd health checks can use any local address. Anything else is answered
`421 { message }` before any other check; websocket upgrades get a plain `421`. This is
DNS-rebinding protection for a server that listens on localhost behind a reverse proxy.

### Polled answers

`GET /api/pve/cluster/resources`, `GET /api/pve/cluster/tasks` (both without a query string) and
`GET /api/overview` carry an `ETag` that names their value. Send it back in `If-None-Match`:

- nothing changed: `304` without a body;
- something did, and the request also says `A-IM: pocketpve-patch`: `226` with `IM:
  pocketpve-patch`, the new `ETag`, and a patch to the answer that the sent tag names;
- otherwise, and for a tag the server does not know (it restarted, or it is another host's): `200`
  with the whole answer.

A patch mirrors the answer. An object holds what changed, by key or array index; an array of one
element is a new object or array in that place; anything else is the new value. `{ "4": { "cpu":
0.2, "ha": [{ "managed": 1 }] } }` sets two fields of row 4. An object that lost or gained a key,
and a list that got longer or shorter, come whole.

The server asks Proxmox as it always does, after every check, and compares what it got with what it
got last time. Equal means equal values: Proxmox writes the keys of a row in a new order each time.
In these two Proxmox lists the keys are sorted, and rows keep their places while the same ones are
listed. The answer to an agent token that is limited to some guests is always whole, without a tag.

### Passkeys

A passkey is bound to the host name (WebAuthn rpId) of the page it was made on, so one made
at `https://pocketpve.example.lan` does not work at `https://pocketpve.example-tailnet.ts.net`: add one
on each address. The server takes the relying party from the request's `Origin`: it must be
`https://`, or `http://localhost` (a secure context); its host must be a name, not an IP
address; it must be listed in `APP_ALLOWED_HOSTS` when that is set (an entry without a port
matches every port), and it must equal `Host` or `X-Forwarded-Host`. The rpId is the
origin's host name without the port; every stored passkey carries its rpId and origin, and
only passkeys of the request's rpId are offered or accepted. Challenges live in memory,
work once, expire after 2 minutes and are bound to the purpose (register or sign in) and
rpId; a restart forgets them.

### OpenID Connect

Optional sign-in through an OpenID Connect provider (Authentik, Keycloak, Authelia, Pocket ID
and similar), set up with `OIDC_*` ([install guide](install.md#openid-connect-sign-in)):

- Authorization Code flow with PKCE (S256), `state` and `nonce`. The three, the redirect URI
  and the purpose travel in the `pp_oidc` cookie: HMAC-signed with a key of its own (it can
  never pass as a session cookie), `HttpOnly`, `SameSite=Lax` (the provider's redirect back
  is a cross-site navigation), `Path=/api/auth/oidc`, 10 minutes, cleared by the callback.
- Discovery (`<issuer>/.well-known/openid-configuration`) on the first sign-in, retried after
  a failure, refreshed daily. The issuer must match the document's `issuer` exactly.
- ID token: signature checked against the provider's JWKS (cached up to 5 minutes; an
  unknown `kid` fetches it again once the copy is a minute old, so key rotation just
  works), `iss`, `aud` (and `azp`), `exp` and `iat` with 30 s of clock skew, `nonce`.
  `openid-client` does these checks.
- Missing e-mail or groups claim, or (with `OIDC_ALLOWED_EMAILS`) no `email_verified`: the userinfo
  endpoint is asked (same `sub` required). Its `email_verified` counts only for its own address.
- Access: the user must match `OIDC_ALLOWED_SUBJECTS`, `OIDC_ALLOWED_EMAILS` (only when the
  provider says `email_verified: true`) or `OIDC_ALLOWED_GROUPS` (claim `OIDC_GROUPS_CLAIM`,
  a list or a string). Any one rule suffices; the server refuses to start with none.
- Redirect URI: `OIDC_REDIRECT_URI`, or `<scheme>://<host>/api/auth/oidc/callback` of the
  address in use (then `APP_ALLOWED_HOSTS` must be set). With `OIDC_REDIRECT_URI` set, a
  sign-in started on another address is first redirected to that one.
- A sign-in counts as a fresh check (the last 5 minutes) only when the ID token's `auth_time` is
  that recent; an ordinary sign-in sends a very large `max_age` to get it. A provider that sends
  no `auth_time` is trusted at every sign-in.
- A passkey added from an OIDC session remembers that user (subject, verified e-mail, allowed
  groups) and is refused once the rules no longer let them in. After
  `POST /api/security/sign-out-others` it also needs a sign-in or unlock through the provider by
  the same subject since (`"Sign in with <name> once to use this passkey again"`); that sign-in
  updates what the passkey remembers. A passkey sign-in, or adding a passkey from one, does not
  count. Agent tokens are not affected by this.
- The provider's word counts for 30 days. A session with an OIDC user behind it (signed in with
  OIDC, or with a passkey that user added) ends that long after the provider last vouched for
  them, however much it is used; `Max-Age` never goes past that. Their passkey is refused then
  too, with the same message. A sign-in or unlock through the provider by the same subject in
  between moves it, and the next request of each of their sessions gets a new cookie. A cookie
  with an OIDC user and no such time is refused, and so is their passkey until they sign in
  through the provider once. Password sessions, passkeys without an owner, agent tokens and servers without
  OIDC have no such limit.
- `OIDC_ONLY=1` turns password sign-in (and password unlock) off; passkeys still work. Settings actions that ask for the password again (adding a passkey, TOTP) ask for a verification in the last 5 minutes instead (`403 { need: "verify" }`).

### App lock

A per-device lock: after 1, 5, 15 or 60 minutes in the background or idle, the session must
verify again (passkey, password with its code, or OIDC) before the API answers it.

The server enforces it; the client sends nothing extra:

- The timeout is signed into the session cookie. Per session id the server keeps, in memory,
  the last activity (any API call with `X-Requested-With`, as the app sends it, or what a person does in a console, while unlocked) and the
  last verification.
  A second signed cookie, `pp_lock` (HttpOnly, `SameSite=Lax`, on `/api/auth` only), says that
  this browser has the lock on, for the moments the session cookie is not there: after signing
  out, and when an OIDC sign-in is started from another site. The timeout chosen last is kept
  in memory too and wins over an older cookie, which an answer still under way could put back.
  In a terminal that is typed or pasted input: not resizes, not what a page reports about itself
  (`2:` and `4:` frames, see [Consoles](#consoles)), and not the terminal's own answers to the
  program (cursor position, colours and the like). In a graphical console it is keys, the pointer
  and paste, not the viewer's requests for screen updates. So a screen left running does not keep
  a session unlocked.
- A request more than the timeout after the last activity locks the session. A locked
  session gets `423 { message: "This device is locked" }` from every API route except
  `/api/auth/*` and `/api/lock/*`, its console upgrades get `423`, and its open consoles are
  closed, also those opened before the lock was turned on. From then on (and after sign-out)
  their input is dropped, and a client that does not answer the close is cut off within a few
  seconds. `/api/auth/me` answers the locked shape without host data. Locked stays locked until
  a verification; refused requests never count as activity.
- After a restart (or with more than 10,000 sessions tracked) a session with the lock on and
  no record is locked: it fails closed.
- The app polls while visible and stops while hidden, so the server's gap catches a phone that
  was put away. Idle while visible (the polls go on) is the client's part: no touch or key for
  the timeout calls "lock now", and so does the first touch or key after it. Time with the app
  hidden counts, and coming back does not start it again. When the server cannot be reached, that is the first thing the
  app sends once it can be, before it asks for the session again. Hidden, the app covers its screen at once so the app switcher
  snapshot shows nothing.

| Route | Notes |
|---|---|
| `POST /api/lock/lock` | Lock now. `409` when the lock is off. Answers `Lock`. |
| `POST /api/lock/passkey/options` | Body `{}`. Request options with `userVerification: "required"` and this host name's passkeys; the challenge is bound to unlocking. A session holds at most 3 pending ones; its own oldest goes first. |
| `POST /api/lock/unlock` | Body `{ response }` (passkey) or `{ password, code? }`. `200 { ok: true, ...Lock }`; `{ ok: false, need: "totp" }` when TOTP is on and `code` is missing. Wrong ones answer `403` and count against the login limit (`429` after five), as does a passkey whose OIDC user no longer passes the access rules. Password: `403` with `OIDC_ONLY`, or when `AUTH_REQUIRE_2FA` refuses the password. Also works while unlocked, as the fresh check below. |
| `POST /api/lock/settings` | Body `{ minutes: 0 \| 1 \| 5 \| 15 \| 60 }` (0 = off). Re-signs the cookie. Turning it off or making it longer needs a verification in the last 5 minutes (sign-in or unlock), else `403 { need: "verify" }`; `423` while locked. |
| `GET /api/auth/oidc/start?purpose=unlock` | Unlock through the provider, or the fresh check of a session without an app lock: asks for a fresh login (`prompt=login`, `max_age=0`, `auth_time` checked) and, for a session that signed in with OIDC, the same subject. The session id and subject travel in the signed transaction cookie: the callback does not get the `SameSite=Strict` session cookie after a login form on the provider's site. |

`Lock = { minutes: number | null, locked: boolean, unlockedUntil: number | null, verifiedAgo?: number }`
(ms; `verifiedAgo` is how long ago a factor was verified, given while the lock is on and open).
The app also remembers the timeout in `localStorage`, so signing in again on that device
turns it back on. A browser whose site data was deleted, or that opens the app at another of its
addresses, says nothing about a lock. So while any session of the last 30 days has the lock on
(kept in `sessions.json`), every OIDC sign-in asks the provider for a fresh login: its own open
session is not enough. What the lock does not cover: someone who has the phone unlocked and the
app open before the timeout.

### Security settings

Signed-in routes for Settings > Security. A password re-entered here that is wrong answers
`403 { message: "Wrong password" }` (not 401, which would read as a lost session) and counts
against the login limit.

Where the password alone no longer signs in (`passwordLogin` is not `"password"`), it does not
change passkeys or TOTP alone either. The routes below that take `{ password }` (and removing
a passkey) then also need a sign-in or unlock with every factor in the last 5 minutes, or a
`code` (TOTP or recovery code) next to the password; else `403 { need: "verify" }`. A wrong
`code` counts like one at sign-in.

| Route | Notes |
|---|---|
| `GET /api/security` | `{ rpId: string \| null, method: "password" \| "password+2fa" \| "passkey" \| "oidc", user: string \| null, require2fa: boolean, passwordLogin: "password" \| "password+totp" \| "refused", passkeys: Passkey[], totp: { enabled, enabledAt: number \| null, recoveryCodesLeft: number }, oidc: Oidc \| null }` with `Passkey = { id, name, createdAt, lastUsedAt: number \| null, rpId, origin, backedUp }` (times in ms). `rpId` is this page's host name; `method` is how this session signed in (`user`: its OIDC e-mail or subject); `passwordLogin` is what a password sign-in needs now. `Oidc = { name, issuer, clientId, publicClient, redirectUri, scopes, rules: { subjects: number, emails: number, groups: string[], groupsClaim }, only }` (no secret; `redirectUri` is the one for this address). |
| `POST /api/security/passkeys/options` | Body `{ password }`. `PublicKeyCredentialCreationOptionsJSON` for this host name: `residentKey: "required"`, `userVerification: "required"`, attestation `none`, `excludeCredentials` = passkeys of this rpId. `409` at 50 passkeys. |
| `POST /api/security/passkeys` | Body `{ response: RegistrationResponseJSON, name?: string }`. Verifies against the challenge, origin and rpId and stores the passkey; answers the new `Passkey`. `400` when it does not verify, `409` when it is already registered. |
| `POST /api/security/passkeys/:id/rename` | Body `{ name }`, 1 to 64 printable characters. |
| `POST /api/security/passkeys/:id/delete` | Removes it. Sessions stay signed in. |
| `POST /api/security/sign-out-others` | Body `{ password, endpoint? }`, the password checked like the other changes here. Every session issued up to now is refused and its consoles close; this one gets a new cookie (its old one still passes for 30 seconds, for reads already sent; a change with it gets `409`). Every push subscription is removed except the one with `endpoint` (this device's). OIDC users' passkeys need a new sign-in at the provider (see [OpenID Connect](#openid-connect)). Agent tokens are not affected. |
| `POST /api/security/totp/setup` | Body `{ password }`. `{ secret, uri, period }`: a new base32 secret (160 bits) and its `otpauth://totp/PocketPVE:<host>?...` URI, which the app draws as a QR code locally. Kept in memory for 10 minutes until confirmed; `409` when TOTP is already on. |
| `POST /api/security/totp/enable` | Body `{ code }` from the new secret. `{ recoveryCodes: string[] }`: 10 one-time codes (`xxxx-xxxx-xxxx`, about 60 bits each), shown this once; the server keeps only scrypt hashes. `400` on a wrong code (counted), `409` when the setup expired. |
| `POST /api/security/totp/disable` | Body `{ password }`. Turns TOTP off and drops the recovery codes. |
| `POST /api/security/totp/recovery-codes` | Body `{ password }`. `{ recoveryCodes }`: a new set; the old codes stop working. |

These are stored in `DATA_DIR/auth.json` (mode 600, atomic writes). A write that fails answers
`500` and changes nothing.

## Hosts

One server can manage several unrelated Proxmox VE installs (`HOSTS_FILE`, see
docs/install.md); without it there is one, with the id `default`. One login covers all of
them; `READ_ONLY` and `ALLOW_ACCESS_WRITES` apply to all of them.

Every authenticated route below (`/api/pve/*`, `/api/console/*`, `/api/host/*`) works on
one host, named by the request header `X-PocketPVE-Host: <id>`. Websockets cannot carry
headers from a browser, so `WS /api/console/term` takes `?host=<id>` instead. No value (or
an empty one) means the first host; an id the server does not know is answered
`400 { message }` (a plain `400` for a websocket upgrade). The VNC websocket needs no host:
its id already belongs to the host the ticket was made on. `/api/hosts/:id/*`
([Wake-on-LAN](#wake-on-lan)) acts on the host in its path instead.

Each host has its own PVE client and certificate trust (connections kept alive, 5 s connect
timeout), at most 10 connections, its own read cache and request dedupe, its own SSH shells and sensors, and its own protected VMIDs. Server code
reads the request's host as `c.var.host` (`{ id, name, config, pve, sensors, shells, nodeShell, wake }`).

Reads of one host stand in three lines, so that slow ones hold up nothing else (`READS` in
`server/src/pve.ts`): two at a time for those that wait for a storage, a guest agent (one at a time), a
disk's SMART data or another server, three for what Home polls (`cluster/resources`, `cluster/tasks`, node
`status`), four for the rest. A write never waits for a read. Time spent in line counts towards the
15 s a read may take, after which it is answered `504`.

## Proxmox passthrough

`GET|POST|PUT|DELETE /api/pve/<path>?<query>` maps to `<PVE_URL>/api2/json/<path>?<query>`
on the request's host (its `url` in `HOSTS_FILE`).

- Only these four methods exist (`405` otherwise).
- The query string may not contain a literal `;` (`400 { message: "Invalid query string" }`):
  PVE splits parameters on `;` as well as `&`, so it could hide a parameter from the guards
  below. Send it percent-encoded (`%3B`) when it is part of a value.
- The query string is written anew before it is sent on, every parameter as `name=value` with
  anything special encoded: PVE drops whatever follows a second `=` (it reads `a=b=c` as `b`),
  so passed on as it came it could mean something else there than it did to the guards.
- Path segments may contain `A-Z a-z 0-9 . _ : @ ! + = , ~ -`, percent-encoded or not. The volume segments after `nodes/<node>/storage/<storage>/content/` may hold any file name except control characters and `\` (an ISO copied onto the storage by hand can be named `Debian (1).iso`); send them percent-encoded.
  A UPID can therefore be sent raw or through `encodeURIComponent`; either way it reaches
  PVE correctly encoded. Empty segments, `.`/`..`, encoded slashes (`%2F`) and anything
  else answer `400 { message: "Invalid Proxmox API path" }`. A volume id that contains
  a slash (`local:backup/vzdump-….zst`) is sent with a literal `/`, as PVE's own UI does.
- A parameter may be sent once: a name that appears both in the body and in the query string,
  or twice in the query string (also when spelled differently, `vmid` and `v%6Did`), answers
  `400 { message: "Parameter \"vmid\" is sent more than once …" }`, and so does a NUL
  character (`%00`) in a name or value. PVE reads both places, lets the query string win and
  joins repeated names into one multi-value, so the guards below could otherwise judge a
  different value than the one PVE uses.
- Request bodies are JSON objects; the server converts them to
  `application/x-www-form-urlencoded` (booleans become `1`/`0`, `null`/`undefined`
  keys are dropped, arrays of strings/numbers are joined with commas; nested values
  answer `400`). For `DELETE` the body is appended to the query string, which is the
  only place PVE reads `DELETE` parameters from.
- Success: the HTTP status from PVE and the **unwrapped** `data` value as JSON
  (so `GET /api/pve/version` returns `{ "version": "9.2.26", ... }`, and a power
  action returns the UPID as a JSON string).
- When PVE's response also has a non-empty top-level `changes` string (the pending network
  configuration diff of `GET nodes/<node>/network`), it is sent in the response header
  `X-PVE-Changes` as **base64 of its UTF-8 text**; the body stays the unwrapped `data`.
  No header means no pending changes. In the browser:
  `new TextDecoder().decode(Uint8Array.from(atob(h), (c) => c.charCodeAt(0)))`.
  The text is capped at 6 KiB of UTF-8 (cut on a character boundary) so the header stays
  under proxy limits; when it was cut, `X-PVE-Changes-Truncated: 1` is set as well.
- When PVE's response has a top-level `total` (how many rows a paged list has, whatever `start`
  and `limit` say), it is sent in the response header `X-PVE-Total`: a whole number, 0 or more.
  A list that was filtered for an agent token never has it.
- Failure: the PVE status code with `{ message, errors? }` (`message` falls back to
  the HTTP status text when the body has none). `502` when PVE is unreachable, `504`
  on timeout (15 s default, 60 s for non-GET). One exception: a `401` from PVE means
  the server's API token was rejected, and is reported as `502` so the browser never
  mistakes it for an expired PocketPVE session.
- A cluster node that is off: pveproxy answers `595` after some seconds of trying to connect to it.
  Every other read under `nodes/<node>/` gets that same answer at once for the next 5 s, then one
  asks again. Writes are always sent, and so are reads of a guest's firewall, which need no node.
- `GET cluster/resources` is cached for 1.5 s and concurrent identical GETs are
  de-duplicated, so many components can poll it cheaply. The cache is the host's shared read
  cache, also used by the alert checker, the overview and the storage-forecast route (at
  most 32 answers, none older than 30 s, failures never kept); any write to the host
  through PocketPVE empties it.
- Guards, answered with `403 { message }`:
  - `READ_ONLY=1`: every non-GET is refused, and so are both console endpoints
    (a shell is not read-only). So are the reads that make the node connect to an address
    named in the request: `GET nodes/<node>/query-url-metadata`, `nodes/<node>/query-oci-repo-tags`,
    `nodes/<node>/scan/(nfs|cifs|pbs|iscsi|glusterfs)` and `cluster/acme/(meta|tos)`. They change
    nothing, but they would let a session probe the network around the Proxmox host.
  - Always, whatever `PROTECTED_VMIDS` says:
    - non-GET under `access/` (users, API tokens, ACLs, passwords, TFA, realms, `access/ticket`)
      is refused unless `ALLOW_ACCESS_WRITES=1` is set. A stolen PocketPVE session must not be
      able to mint lasting Proxmox credentials that survive a password change. Reads stay allowed.
    - the guest agent and the raw QEMU monitor of a VM: every `nodes/<node>/qemu/<vmid>/monitor`
      and `.../agent/...` request is refused, reads included (`file-read` is a GET), since they run
      commands and read files as root inside the VM with no guest login. Only the agent commands
      that report something and take no input pass: `ping`, `info`, `get-fsinfo`, `get-host-name`,
      `get-memory-block-info`, `get-memory-blocks`, `get-osinfo`, `get-time`, `get-timezone`,
      `get-users`, `get-vcpus` and `network-get-interfaces`, also as the `command` of
      `POST .../agent`. `GET .../agent` (the list of commands) passes.
    - `POST nodes/<node>/execute` (a batch of arbitrary API calls) is refused, since it would
      carry any call past these guards.
    - the management interface: the interface holding the node's IP is never deleted or
      readdressed through PocketPVE, so a wrong edit cannot cut off a host that is only reachable
      remotely. Per host and node the server finds the node's IP (`ip` of its entry in
      `cluster/status`, plus, for the API's own node, the IP in `PVE_URL`,
      or what its host name resolves to), matches it against `nodes/<node>/network` (current and pending addresses), and locks
      that interface plus everything below it (bridge ports, bond members, a VLAN's parent; with
      Open vSwitch also an internal port's bridge, its ports and bonds, and their members). The
      result is cached for 5 minutes; a failed lookup is not cached. Then:
      - `DELETE nodes/<node>/network/<iface>` of a locked interface is refused.
      - `PUT nodes/<node>/network/<iface>` of a locked interface must leave everything but
        `comments`/`comments6` as it is. The server reads the interface's staged config and
        refuses a different or missing `address`/`netmask`/`cidr` (v4 or v6: PVE drops the
        address when a PUT leaves it out), a different `gateway`, `bridge_ports`, `autostart` or
        any other key, and a `delete` of anything but the comments.
      - `POST nodes/<node>/network` and `PUT` on any other interface are refused when they put a
        locked device in `bridge_ports`/`slaves`/`ovs_ports`/`ovs_bonds`/`ovs_bridge`, or use the
        management IP, or give it a new or changed address whose network equals or lies inside
        the network of a management interface (IPv6 link-local aside).
      - `POST` and `PUT cluster/sdn/vnets/<vnet>/subnets[/<subnet>]` are refused when the gateway,
        or a subnet of a single address, lies inside such a network of any node, or a node cannot
        be read. Other SDN writes are not judged.
      - When the lookup fails (PVE unreachable, no interface holds the IP), all of the above
        writes are refused for that node (fail closed).
      Applying (`PUT nodes/<node>/network`) and reverting (`DELETE nodes/<node>/network`) the
      pending changes are not interface writes and pass; the UI confirms apply with the diff.
  - `PROTECTED_VMIDS`, or the host's `protectedVmids` in `HOSTS_FILE` (used to protect the VM that hosts this app). Ids are compared
    numerically, and a guest id that is missing or not plain digits where one is needed
    counts as protected (fail closed):
    - every non-GET under `nodes/<node>/(qemu|lxc)/<vmid>` of a protected guest is refused,
      except `POST …/snapshot` (create), `POST …/termproxy`, `POST …/vncproxy` and
      `POST …/clone` (a clone only reads its source). Snapshot rollback and delete stay refused.
    - `POST nodes/<node>/(qemu|lxc)/<vmid>/clone`, of any guest, needs one `newid` that is not
      protected.
    - `POST nodes/<node>/(qemu|lxc)` (create, or restore with `force`) needs a `vmid` that is
      not protected, and no disk key (`scsiN`, `rootfs`, `mpN`, ...) may name a volume of a
      protected guest. Only the target counts: restoring a protected guest's backup
      (`archive`/`ostemplate` naming `vzdump-…-<protected id>-…`) as a new VMID is allowed,
      since it does not touch the protected guest.
    - any other write whose `vmid`, `newid` or `target-vmid` parameter names a protected guest
      is refused (moving a disk into it, allocating a volume for it, ...), and so is a guest
      config write whose disk key (`scsiN`, `virtioN`, `sataN`, `ideN`, `efidiskN`, `tpmstateN`,
      `unusedN`, `mpN`, `rootfs`) names a volume of a protected guest.
    - a protected guest's disk attached to another guest: that guest's `move_disk` /
      `move_volume` of it (copy, move or reassign) and the writes that would delete it
      (`unlink`, `config` with `delete`), rewrite it (rollback to a snapshot that holds it) or
      rename it (`template`) are refused. The server reads the guest's config to
      see whose volume a key names, and refuses when it cannot.
    - bulk actions `nodes/<node>/(stopall|suspendall|migrateall)` and
      `cluster/bulk-action/guest/(shutdown|suspend|migrate)` need a `vms` list that names at
      least one guest, by plain ids, and no protected one.
    - backups: `POST nodes/<node>/vzdump` that includes a protected guest (by `vmid`, by `all`
      without excluding every protected guest, or by `pool`) must send `mode=snapshot` and
      `remove=0`, and must not send `prune-backups`. Stop and suspend mode would take the guest
      down, pruning would delete its older backups. Backup jobs (`POST cluster/backup`,
      `PUT cluster/backup/<id>`) that include a protected guest must likewise send `mode=snapshot`
      and `remove=0` (a job without it prunes by its own or the storage's retention), must not
      send `prune-backups`, and an edit may not `delete` `mode` or `remove`. A job edit that sends
      `exclude` or `delete` counts as including a protected guest (it can pull one into an
      existing all-guests job); one that touches none of
      `vmid`/`all`/`pool`/`exclude`/`delete`/`mode`/`prune-backups`/`remove` is let through
      (schedule, storage, compression, notes, enabled). An edit like that of a job that is
      not disabled afterwards is judged by the stored job (read from PVE; refused when it cannot be
      read): a job that covers a protected guest without `mode=snapshot` and `remove=0` cannot be
      enabled or rescheduled.
    - volumes: `DELETE nodes/<node>/storage/<storage>/content/<volid>` is refused when the
      volume belongs to a protected guest (`vm-<id>-…`, `base-`, `subvol-`, `basevol-`,
      `<storage>:<id>/…`, `vzdump-(qemu|lxc|openvz)-<id>-…`, PBS `backup/(vm|ct)/<id>/…`), and so
      is a `PUT` that clears its `protected` flag. Setting the flag and editing notes stay
      allowed. `DELETE nodes/<node>/storage/<storage>/prunebackups` needs a `vmid` that is not
      protected.
    - HA: writes to `cluster/ha/resources/<sid>` and `POST cluster/ha/resources` for a protected
      guest (`vm:<id>`, `ct:<id>` or `<id>`) are refused, and so are writes to `cluster/ha/rules`
      (PVE 9) whose `resources` names a protected guest or something that is not a guest id. `PUT`
      and `DELETE cluster/ha/rules/<rule>` are also refused when the stored rule holds such a
      guest, whatever the request says, or cannot be read. A migration (of a guest, of several, or
      `migrate` and `relocate` of an HA resource) and a rule change are refused too when a positive
      affinity rule in `cluster/ha/rules` would take a protected guest along, or the rules cannot
      be read (PVE 8 has none).
      `PUT` and `DELETE cluster/ha/groups/<group>` (PVE 8) are refused when a protected guest is
      a resource of that group, or `cluster/ha/resources` cannot be read.
    - pools: a write under `pools` whose `vms` names a protected guest is refused, whether it
      adds or removes it.
    - replication: `POST cluster/replication` and writes to `cluster/replication/<id>` and
      `nodes/<node>/replication/<id>/…` are refused when the job id (`<vmid>-<n>`) names a
      protected guest or is missing.
    - `POST nodes/<node>/storage/<storage>/content/<volid>` (copy) is refused when its `target`
      is a volume name of a protected guest (`vm-103-disk-9`).
  - Not guarded by `PROTECTED_VMIDS`, on purpose: node-level operations such as
    `POST nodes/<node>/status` (reboot/shutdown of the whole host, which takes every guest down,
    the protected ones included), network (beyond the management-interface guard), firewall, disks, services and storage configuration.
    The owner may want to reboot the host from the phone; the UI should confirm it. `READ_ONLY=1`
    does refuse them, like every other write. Note also that the node shell in `"ssh"` mode is a
    root shell on the host: `PROTECTED_VMIDS` and `ALLOW_ACCESS_WRITES` are no boundary there.

### Opening a log

`GET /api/host/log?path=<path>` reads a log of the request's host beside Proxmox and answers all of
it at once. `path` is the log's Proxmox path; anything else answers `400`:

| `path` | Other parameters | Answer |
|---|---|---|
| `nodes/<node>/firewall/log`, `nodes/<node>/<qemu\|lxc>/<vmid>/firewall/log` | | the newest 1500 lines |
| `nodes/<node>/syslog` | `service`, `since` (`YYYY-MM-DD`), both needed | the newest 200 lines of the service |
| `nodes/<node>/tasks/<upid>/log` | `from` (lines to skip, default 0), `to` (stop after this many), `newest=1` (the last lines first) | up to 20,000 lines |

The answer is JSON Lines (`application/x-ndjson`), and each line is sent as soon as it is there:

- `{ from, lines }`: a part of the log; `from` is how many lines of the log come before it. The first
  part is what the screen shows first (about 200 lines), the others hold about 2000 each. With
  `newest=1`, and for firewall and service logs, they go from the end of the log up, otherwise down.
- an empty line: one more read of Proxmox is done, but there is nothing to show yet.
- `{ end, more }`, always the last line: `end` is how many lines there are up to the last one of the
  answer, `more` says that the log goes on. Without it the answer was cut off; the parts before it
  are good.
- `{ error: { status, message, code? } }`, in place of the last line: Proxmox failed after the answer
  had begun. Before that the failure is the answer's own status, as everywhere.

So something arrives after every read of Proxmox, and a client can tell a slow answer (wait) from a
dead connection (silence for longer than Proxmox's 15 s). The app waits 20 s for the next piece,
however long the whole takes, and after a break asks for what is missing with `from` and `to`.
When a later read of a task log fails, the answer ends there with `more: true`.

Proxmox goes through the whole log for every page it answers, so the server asks for few and large
ones, and for smaller ones only where a page is longer than the 32 MB it takes. New lines are read from
Proxmox's own routes, through the passthrough: a firewall or task log with `start`, a service's with
`since` set to the second of its newest line, for which `journalctl` reads only the end of the
journal. Agent tokens cannot use this route; the passthrough answers them.

### Downloads onto a storage

**Outbound requests from the Proxmox node.** `query-url-metadata`, `download-url`,
`oci-registry-pull` and the template download make the *node* fetch the URL, from its own
network position: it can reach the LAN, the cluster and storage networks, and services that
listen only on the node's loopback. PocketPVE does not restrict the address (a signed-in
session already controls the host), so treat these like the other write rights of the app
password. The metadata read answers only a file name, size and MIME type (or PVE's error), so
it is a blind probe rather than a way to read internal pages; `READ_ONLY=1` refuses all of them.

The web UI uses plain passthrough calls; the server adds nothing but the guards above (all three
writes are refused with `READ_ONLY=1` and touch no guest, so `PROTECTED_VMIDS` lets them through).

| Call | Used for |
|---|---|
| `GET nodes/<node>/query-url-metadata?url=&verify-certificates=` | File name, size and MIME type of a URL, asked by the node (a 404 there comes back as `500 { message: "invalid server response: '404 Not Found'" }`). Needs `Sys.Audit` + `Sys.Modify` on `/` or `Sys.AccessNetwork` on `/nodes/<node>`. |
| `POST nodes/<node>/storage/<storage>/download-url` | Body `url`, `filename`, `content` (`iso`, `vztmpl` or `import`), optional `checksum` + `checksum-algorithm` (together), `compression` (ISO only: `gz`, `lzo`, `zst`, `bz2`), `verify-certificates`. Returns a UPID (task type `download`). PVE normalises the file name (anything outside `[A-Za-z0-9_.-]` becomes `_`, everything up to the last slash is dropped), then wants `.iso`/`.img`, `.tar[.gz/.xz/.zst/.bz2]` or `.ova`/`.qcow2`/`.raw`/`.vmdk` (case-sensitive) for the three types (`400 { errors: { filename: "wrong file extension" } }`), and only on file-based storages configured for that content. An existing file is never replaced: the task fails with `refusing to override existing file`. Needs `Datastore.AllocateTemplate` on `/storage/<storage>` and either `Sys.Audit` + `Sys.Modify` on `/` or `Sys.AccessNetwork` on `/nodes/<node>`. Tested on PVE 9.2 with a `root@pam` API token (`privsep=0`); the 9.2 code checks only these privileges, with no `root@pam`-only restriction, so a privilege-separated token that holds them works the same. The UI reads `GET access/permissions?path=` for `/`, `/nodes/<node>` and `/storage/<storage>` and disables the action with the missing privilege named when the token lacks them. |
| `GET nodes/<node>/aplinfo` | The appliance (CT template) index. It is filled by `pveam update` (daily, `pve-daily-update.timer`), which has no API: when the list is empty the UI says so and points at the node shell. |
| `POST nodes/<node>/storage/<storage>/oci-registry-pull` | Body `reference`, optional `filename`. Pulls a Docker/OCI image as a container template (PVE 9 tech preview): the node runs `skopeo copy docker://<reference> oci-archive:<template dir>/<name>.tar` (`500 { message: "Install 'skopeo' …" }` when it is missing). `reference` must match PVE's pattern: optional `host[:port]/`, a lowercase path and a **required** `:tag` (no `@sha256:` digest). The UI expands Docker Hub short names (`alpine:3.22` -> `docker.io/library/alpine:3.22`) and sends the full reference. The file is `normalize(filename ?? reference) + ".tar"` (normalized as above, so the default for `docker.io/library/alpine:latest` is `alpine_latest.tar`; a `filename` of `x.tar` gives `x.tar.tar`, so the UI drops a typed `.tar`). File-based storages with `vztmpl` only; an existing file answers `500 { message: "refusing to override existing file '…'" }` before any task starts. Returns a UPID (task type `ociregistrypull`, id = the file name; the log has skopeo's `Copying blob …` lines, no percentage). Needs `Datastore.AllocateTemplate` on `/storage/<storage>` **and** `Sys.AccessNetwork` on `/nodes/<node>` (no `Sys.Audit`/`Sys.Modify` alternative). The content list shows the result as `vztmpl` with `format: "tar"`; PVE does not mark it as OCI, so the UI treats an uncompressed `.tar` template as an OCI image (PVE itself checks for `oci-layout`, `index.json` and `blobs/` when creating a container). Tested on PVE 9.2.31. |
| `POST nodes/<node>/aplinfo` | Body `storage`, `template`: downloads that template (checked against the index's SHA-512). Returns a UPID (type `download`). Needs `Datastore.AllocateTemplate` on `/storage/<storage>`. |

Both downloads log wget's `--progress=dot:giga` lines (`" 32768K ........ 95% 55.1M 0s"`); the
task pill reads the log of a running `download` task and shows the last percentage.

### Guest firewall

Plain passthrough calls under `nodes/<node>/<qemu|lxc>/<vmid>/firewall/`; a protected guest's
writes are refused like every other write under its path, and `READ_ONLY=1` refuses them all.
The node and datacenter firewall are only read. Behaviour checked on PVE 9.2:

| Call | Notes |
|---|---|
| `POST rules` | Without `enable` the rule is created disabled, without `pos` it goes to position 0; the UI always sends both, plus the list's `digest`. |
| `PUT rules/<pos>` | Keys not sent are kept: clearing one needs `delete=key1,key2`. `moveto=N` (other keys ignored) inserts before the rule that was at N, counted before removal: one up is `pos-1`, one down is `pos+2`. |
| `DELETE rules/<pos>?digest=` | The rules below move up. |
| `POST ipset`, `POST ipset/<name>`, `DELETE ipset/<name>/<cidr>`, `DELETE ipset/<name>` | Send the CIDR's slash literally (`ipset/blocked/203.0.113.0/24`). A set that still has entries cannot be deleted. |
| `POST aliases`, `DELETE aliases/<name>` | Names match `[A-Za-z][A-Za-z0-9_-]+`. |
| `GET refs` | Aliases and IP sets a rule may name (`ref` is `nas` or `+blocked`; `scope` `guest` or `dc`). |
| `GET cluster/firewall/macros` | `{ macro, descr }[]`. |
| `GET log?start=&limit=`, `GET nodes/<node>/firewall/log` | `{ n, t }[]`, lines `VMID LOGID CHAIN TIMESTAMP POLICY: PACKET_DETAILS`; the next page starts at the last `n`. An empty guest log answers `[{ n: 1, t: "no content" }]`. Without `since` only the current (daily rotated) file is read. |

"Block this IP" adds an enabled `in`/`DROP` rule at position 0 with `source=<cidr>`, or adds the
address to the guest's IP set `blocked` (replacing a `nomatch` entry), creating the set and a top
`DROP` rule for `+blocked` when missing. A rule that is already there counts only when it is
enabled, limits nothing but the source and no `ACCEPT` or group rule before it could match; a
disabled one for exactly that source is switched on when that is enough.

## Consoles

Terminal (xterm.js), for the node shell, containers and VMs with a serial port:

`WS /api/console/term?kind=node|upgrade|ct-upgrade|lxc|qemu&node=<node>[&vmid=<id>][&host=<host id>][&cols=<cols>&rows=<rows>]`

- `cols` and `rows` (1 to 1000) are the size the session starts with, the same as a resize sent
  first. With them the session starts without waiting for the page.
- For containers, VMs, and the node shell in `"pve"` mode, the server calls PVE
  `termproxy`, opens the upstream websocket and performs the ticket handshake itself.
  The node shell in `"ssh"` mode is described below; the browser-facing protocol is the same.
- Server to browser: **text** frames are JSON control messages
  (`{ "type": "ready" }`, `{ "type": "error", "message": string }`); **binary**
  frames are raw terminal output.
- Browser to server: text frames in the PVE termproxy framing:
  input `0:<utf8 byte length>:<data>`, resize `1:<cols>:<rows>:` (each 1 to 1000). The
  server sends the keepalive itself. Three more frames are PocketPVE's own and never reach PVE:
  - `2:<total>:`: how many bytes of output the page has drawn since it connected. From the
    first one on (send `2:0:` right after the socket opens), only as much is underway undrawn as
    the link and the page get through in one round trip, which the server measures by these
    reports (server/src/term-window.ts; 128 KiB until it has, never less than 32 KiB); the rest
    waits in the program, as it would for a slow terminal. That keeps Ctrl+C quick in the middle of
    a flood without leaving the link idle. Report as soon as all that arrived is drawn, once per
    frame at most, and at least every 16 KiB. A page that never reports gets what its socket takes.
  - `3:`: sent after Ctrl+C. If output is waiting, what was printed before the interrupt is left
    out, except for its last 8 KiB, with a note of how much in its place
    (server/src/term-output.ts). It ends at the `^C` the terminal prints. The same goes for more of it that piles up in the next 5 s,
    until something is typed. Do not send it while a full-screen program is open: it would
    miss a part of its screen.
  - `4:`: the page went to the background, where browsers slow it down. Output is not held back
    for it until its next `2:`.

  Other text frames and all binary frames from the browser are ignored; input sent
  before `ready` is queued.
- The socket closes when either side closes. On failure the server sends the `error`
  message first and then closes.
- Limits: a browser frame may be at most 1 MiB; input queued before `ready` is capped at
  64 KiB (the rest is dropped); the server pings every 30 s and drops a socket that did not
  answer the previous ping. It pings Proxmox too: a host that answered pings before and then leaves
  two in a row unanswered, while printing nothing, is gone, and its consoles close with an `error`.
  At most 16 console websockets are open at a time (the upgrade
  for a 17th answers `503`). The limits count consoles of all hosts together; the 4 SSH
  shells below are per host.
- The upgrade itself is refused with a plain HTTP status when the request target is
  malformed (`400`), the session cookie is missing (`401`), the host is not in `APP_ALLOWED_HOSTS` (`421`), the `Origin` header
  does not match the `Host`/`X-Forwarded-Host` (`403`), the server is read-only (`403`)
  or the parameters are invalid (`400`).
  Browsers only surface that as a failed connection.
- Container consoles (`kind=lxc`) attach directly to the container's tty.

Node shell (`kind=node`), two modes, reported as `features.nodeShell`:

- `"ssh"`, when `SSH_TARGET` is set and `python3` exists on the PocketPVE machine: an
  interactive root shell over `ssh -tt` (key authentication, `BatchMode`) on a local
  pseudo terminal. PVE is not involved, so this works with any API token.
  - Give the size in the address, or send the first resize right after the socket opens: it is
    the size the session starts with. Without one the server waits 250 ms and starts at 80x24. Later resizes apply live.
  - `ready` is sent with the first byte of output from the host (the login banner or
    prompt). Input sent before that is queued (up to 64 KiB).
  - If ssh ends before any output (unknown host key, rejected key, host down), the server
    sends `{ "type": "error", "message": "Node shell failed: <last line ssh printed>" }`
    and closes.
  - The socket closes when the shell exits; closing the socket ends the SSH session. When the
    connection to the host broke instead, an `error` (`"Connection to the host lost: …"`) comes first.
  - At most 4 such shells are open at a time; a fifth gets
    `{ "type": "error", "message": "Too many shells are open (limit 4). …" }` and is closed.
  - `node` must be a valid node name. In a cluster only the node that `PVE_URL` points at
    (the host behind `SSH_TARGET`) gets the SSH shell; other nodes use `"pve"` mode.
- `"pve"`, otherwise: PVE `termproxy`, which lands on a `login:` prompt, not a root shell.
  PVE skips the login only for a real `root@pam` password session, never for an API token.

Node upgrade (`kind=upgrade`, `features.upgrade`): runs the fixed command
`apt-get dist-upgrade` on the host over `ssh -tt`, on the same pseudo terminal bridge and with
the same protocol and limits as the `"ssh"` node shell, so the user answers apt's questions.

- Why not PVE: its own UI uses `termproxy` with `cmd=upgrade`, but `POST nodes/<node>/termproxy`
  honours `cmd` only when the ticket user is exactly `root@pam`. An API token
  (`root@pam!name`) is answered with a ticket all the same, and then gets `/bin/login`
  (checked in `PVE/API2/Nodes.pm` on PVE 9.2). There is no fallback to `termproxy`.
- Needs `SSH_TARGET` and `python3`; otherwise the socket gets
  `{ "type": "error", "message": "Upgrading from PocketPVE needs SSH_TARGET …" }` and is closed.
  Only the node `PVE_URL` points at can be upgraded; another node gets an `error` as well.
  With `HOSTS_FILE` this is per host (`sshTarget`, `url`), and `?host=` picks the host.
- One at a time per host: a second one gets `{ "type": "error", "message": "Upgrade is already running in another window." }`.
- Nothing from the request reaches the command; `node` only selects which node is meant.
- When apt-get exits, the server writes `--- apt-get dist-upgrade finished ---` (or
  `ended with exit status N`) to the terminal, closes the socket and drops the cached
  `GET /api/host/reboot-required` answer.
- Closing the socket (leaving the page, a dropped phone connection after the 30 s heartbeat)
  hangs up the terminal, which interrupts apt-get, as closing PVE's own upgrade window does.
- Refused in read-only mode like every console. The web UI opens it only right after the user
  confirmed the upgrade on the Updates tab.

Container upgrade (`kind=ct-upgrade&vmid=<id>`, `features.upgrade`): runs
`pct exec <id> -- env LC_ALL=C.UTF-8 apt-get dist-upgrade` on the host over `ssh -tt`, like
the node upgrade: one at a time per host (`"Update is already running in another window."`),
the same exit line, the same hang-up behaviour. `<id>` is taken from the host's own
`cluster/resources` answer: type `lxc`, running, on the node `PVE_URL` points at (which must
match `node`), not a template. Protected containers get an `error` frame, `READ_ONLY` refuses
the socket. See [Container updates](#container-updates).

Graphical console (noVNC) for VMs:

1. `POST /api/console/vnc` with `{ node, vmid }` returns `{ id, password }`
   (or a PVE error as `{ message }`, `403` in read-only mode).
2. Within 30 s open `WS /api/console/vnc/<id>`; it is a raw binary RFB stream.
   The server has logged in to the display by then (classic VNC authentication, RFB 3.8) and
   offers the viewer a display without a password, its whole greeting at once (the version as a message of its own, which noVNC needs); the viewer's
   answers to that go no further. A display that wants any other login is passed through as it
   is, and a refused one says so as VNC does, also when the display has closed by the time the
   viewer comes. `password` is the VNC credential for those.
   The id works once; afterwards, or after 30 s, the upgrade answers `404`.
   At most 8 such sessions can wait for their browser at a time; step 1 then answers `429`.

The server connects to PVE during step 1 (PVE itself only waits about 10 s for a
client), logs in (server/src/vnc-login.ts), and keeps the greeting until the browser attaches.

## Host sensors

`GET /api/host/sensors/history?timeframe=hour|day|week|month|year` returns the temperature
history PocketPVE samples itself (Proxmox keeps none): `{ available, step, series: { key, group: "cpu" | "drive" | "other", label, high?, crit? }[], rows, since }`.
`rows` has the shape of PVE's rrddata: `time` (s) plus `<key>` (average) and `<key>:max` (peak)
per bucket; a row with only `time` is a gap. The server reads each SSH host's sensors once a
minute (backing off up to 15 min while a host does not answer), reduces them to one series
per CPU and drive and the hottest of each other kind, and keeps fixed rings (1 min for a day,
30 min for a week, 2 h for a month, 1 day for a year) in `DATA_DIR/temps.json`, with the samples
since its last rewrite in `DATA_DIR/temps.log`.

`GET /api/host/sensors` returns
`{ available: boolean, readings: { chip: string, label: string, temp: number, high?: number, crit?: number }[], reason?: "no-ssh" | "not-installed" | "unreachable" | "error" }`.
`reason` says why there are no readings; `"not-installed"` means `sensors` is missing on the host (exit status 127).
Temperatures are not in the PVE API, so the server runs `sensors -j` on the host
over SSH (`SSH_TARGET`, e.g. `root@proxmox`, optional `SSH_PORT`; per host `sshTarget`/`sshPort`)
and caches the result for 10 s per host. The short ssh runs (sensors, the reboot-required check,
the Wake-on-LAN relay) share one connection per target (OpenSSH `ControlMaster=auto`,
`ControlPersist=90s`, sockets in `$XDG_RUNTIME_DIR` or the temp dir under
`pocketpve-ssh-<uid>`, mode 700); when that directory is not private or its path is too long,
each run connects on its own. The node shell and the upgrade terminal never share.
`available` is `false` when `SSH_TARGET` is unset or the command fails (a failure is
cached for the same 10 s).

## Container updates

Package updates inside running LXC containers on the node behind `SSH_TARGET`, over
`pct exec` (the SSH user must be root). Owner sessions only: agent tokens get `403`.

- `GET /api/host/updates`: `{ available, reason?: "no-ssh" | "no-node", node, containers: { vmid, name, protected, result: Result | null }[] }`.
  Lists the running containers and what was read before; runs nothing in them.
- `GET /api/host/updates/:vmid[?fresh=1]`: `{ vmid, name, protected, result: Result }`.
  A cached result younger than 10 minutes (errors are not reused), else a simulated upgrade.
- `POST /api/host/updates/:vmid/check`: `apt-get update`, then the same. Refused with `403`
  in read-only mode and for a protected container.

`Result = { status: "ok" | "unsupported" | "no-lists" | "error", readAt, listsAt: number | null, packages: { name, from: string | null, to, security: boolean }[], security: number, held: string[], removed: string[], rebootRequired: boolean, error?, warning? }`.
`warning` says `apt-get update` failed (the list is then from the older lists). `listsAt` is
the newest of apt's periodic stamps and list directories, so it is approximate.

`:vmid` must be digits naming a running container of that node (else `400` or `404`). The
commands are fixed; only that id, taken from the host's answer, varies:

```
timeout -k 5 <seconds> pct exec <id> -- sh -c '<fixed script>'
```

The script sets `LC_ALL=C`, stops unless `/etc/debian_version` and `apt-get` exist, looks
for `/run/reboot-required` and package lists, and runs
`apt-get -s -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= dist-upgrade` (nothing is
installed or written). A check first runs `apt-get -o APT::Update::Error-Mode=any update`.
Both have a timeout inside the container, on the host (`timeout`, 50 s for a read and 205 s
for a check, since a container controls its own tools) and in the server, output is capped at 1 MB,
control characters are stripped and only well-formed names and versions are returned. At
most 3 containers per host are read at once.

## Reboot required

`GET /api/host/reboot-required` returns

```
{ available: boolean, required: boolean, source: "ssh" | "api" | null,
  flag: boolean | null, packages: string[],
  runningKernel: string | null, newestKernel: string | null, kernelPending: boolean,
  checkedAt: number }
```

- `required` is `flag || kernelPending`.
- With `SSH_TARGET` the server runs one fixed script on the host: `uname -r`, whether
  `/var/run/reboot-required` exists (`flag`; `packages` from `/var/run/reboot-required.pkgs`)
  and the installed `proxmox-kernel-*`/`pve-kernel-*` packages (`dpkg-query`, state `ii`).
- Without SSH, or when that fails, it asks PVE: the running kernel is `current-kernel.release`
  of `GET nodes/<node>/status`, the installed ones are the `Installed` packages of
  `GET nodes/<node>/apt/versions`. `source` is then `"api"` and `flag` is `null` (unknown).
- `kernelPending`: the newest installed kernel image (`proxmox-kernel-7.0.14-30-pve-signed` →
  `7.0.14-30-pve`; meta packages such as `proxmox-kernel-7.0` are ignored) is newer than the
  running one, compared number by number. A pinned older kernel (`proxmox-boot-tool kernel pin`)
  is not taken into account.
- `available: false` when neither answered. The answer, failures included, is cached for 60 s;
  an upgrade terminal that ends drops the cache. The [overview](#overview) shows the last answer
  while a newer one is read.
- Per host: the request's host (`X-PocketPVE-Host`) is checked with its own `sshTarget` and
  PVE client, and each host has its own cache.

## Alerts

A checker in the server reads every configured host once a minute, the hosts in parallel and
each host's requests one after the other; a run never overlaps the previous one
(`cluster/resources`, `cluster/tasks`, which may come from the host's shared read cache when
another reader got them less than 5 s before; SMART through `nodes/<node>/disks/list` and
`disks/smart` every 30 minutes; the host sensors; the reboot-required check; storage fill
forecasts from an hourly RRD cache, see [Storage forecast](#storage-forecast)), and keeps
alerts in `DATA_DIR/alerts.json`, with separate state per host. An alert is
`{ id, rule, severity: "warning" | "critical", title, body, url, host, hostName, firstSeen, resolvedAt, ackedAt, snoozedUntil, closedBy, event, mutable, subjectLabel }`
(times in epoch ms; `url` a path in the app that names its host, such as
`/guests/qemu/106?host=home`; `resolvedAt` null while open; `ackedAt`/`snoozedUntil` null
unless acknowledged/snoozed; `closedBy` `"dismissed"`, `"muted"` or null; `event` true for
alerts that can be dismissed (failed tasks, rising SMART errors); `mutable` and
`subjectLabel` say whether "mute this subject" applies and what it is called). `rule` is one of
`guestStopped`, `taskFailed`, `storage`, `smart`, `temperature`, `rebootRequired`,
`unreachable`, `storageForecast`, `backupAge`, `backupDegraded`. Settings, push subscriptions and [notification channels](#notification-channels) are global, not per host. There is at most one open alert per subject; a push goes out
when it opens, when it escalates to critical and, with `notifyResolved`, when it resolves
(recovery from `unreachable` always, unless it was acknowledged or snoozed); [quiet hours](#quiet-hours) can delay delivery. Conditions resolve after 2 clear checks; a failed task
resolves when the same job later succeeds (a guest's task on any node, since guests move; any
other on the same node), or after 24 h. A "SMART errors rising" alert stays 24 h after the
latest rise.

A storage that all nodes share raises one `storage` and one `storageForecast` alert, not one
per node, and a mute of it under any node holds. A failed task counts even when it reaches the
cluster's task list up to 10 minutes late. The temporary guest of a [backup test](#backup-tests),
and that guest's tasks, raise nothing. A `storageForecast` alert clears after 2 clear readings of
the storage's history (read hourly), not 2 checks of the same one.

**What counts.** An alert *counts* (nav badge, app icon, `open`, `hosts[].open`) when it is
unresolved, not acknowledged and not snoozed (`needsAttention` in `server/src/alerts/engine.ts`;
a snooze stops hiding it the moment `snoozedUntil` passes). Anything that shows an alert
count uses `open` or `hosts[].open`, never `open + acknowledged + snoozed`.

- **Acknowledge**: stays listed under `acknowledged`, no longer counts and pushes nothing
  (no escalation and no resolve push), unless its severity rises above the one it was
  acknowledged at (warning to critical): then the acknowledgement ends, it counts again and
  the escalation is pushed. If it resolves and later comes back it is a new, normal alert.
- **Snooze** (`1h`, `8h`, `1d`, `1w`): listed under `snoozed`, uncounted and silent until
  `snoozedUntil` (an escalation meanwhile is silent too). If still open then, it counts again
  and pushes once: "Still: <title>". A snoozed alert that resolves never pushes.
- **Dismiss** (events only): resolves it now (`closedBy: "dismissed"`), silently. The next
  failure of the same job opens a new alert.
- **Mute this subject**: a per-host exception in `settings.muted`; that rule never raises
  for that subject on that host, and its open alerts close at once (`closedBy: "muted"`).
  Subjects: a guest (`qemu/106`) for `guestStopped`; a guest id (`106`) for `taskFailed`,
  all task types; `node/storage` (`storage` and `storageForecast`, muted separately); a disk serial, or its path when it has none (both SMART alerts, and `backupDegraded`, muted separately); a guest (`qemu/106`) for `backupAge`; `chip/label`; `reboot`
  (the host's reboot-required). `unreachable` and bulk tasks without a guest cannot be muted.

When `DATA_DIR` is not usable every route below answers `503 { message }`.

| Route | Notes |
|---|---|
| `GET /api/alerts` | `{ open: Alert[], acknowledged: Alert[], snoozed: Alert[], recent: Alert[], checkedAt: number \| null, pveReachable: boolean, hosts: { id, name, reachable, checkedAt, open, critical }[] }`, all hosts (the `X-PocketPVE-Host` header does not filter). `open` holds only the alerts that count (see above), `hosts[].open`/`critical` count them per host; `snoozed` is soonest-to-wake first; `recent` are resolved alerts of the last 7 days, newest first; `checkedAt` is the oldest host's last check |
| `POST /api/alerts/ack` | Body `{ id }` (the alert's `id`; in the body because it holds `/`, `:` and sometimes a UPID). Answers the alert. `404` unknown id, `409` already resolved. `POST /api/alerts/unack` undoes it |
| `POST /api/alerts/snooze` | Body `{ id, duration: "1h" \| "8h" \| "1d" \| "1w" }`; replaces an acknowledgement (and an acknowledgement replaces a snooze). `POST /api/alerts/unsnooze` `{ id }` ends it now |
| `POST /api/alerts/dismiss` | Body `{ id }`; events only (`409` for a condition, which clears by itself) |
| `POST /api/alerts/mute` | Body `{ id }`: mutes the alert's subject on its host (the server derives it). `{ mute: { host, rule, subject, label, createdAt }, settings }`; `409` when the alert cannot be muted. Unmute by `PUT /api/alerts/settings` with `unmute` |
| `GET /api/alerts/settings` | `{ guestStopped: { enabled }, taskFailed: { enabled, backupsOnly }, storage: { enabled, warnPct, critPct }, smart: { enabled }, temperature: { enabled, threshold: "crit" \| "high" }, rebootRequired: { enabled }, unreachable: { enabled, checks }, storageForecast: { enabled, warnDays, critDays }, backupAge: { enabled, days }, backupDegraded: { enabled }, notifyResolved, muted: { host, rule, subject, label, createdAt }[], quietHours: { enabled, start: "HH:MM", end: "HH:MM" } }` |
| `PUT /api/alerts/settings` | Partial object of the same shape, merged; `muted`, when given, replaces the whole list (at most 500); `unmute: { host, rule, subject }` instead removes that one mute and keeps the rest. `400 { message, errors }` with keys like `storage.critPct` or `muted.0` (warnPct 50-99, critPct 51-100 and above warnPct, checks 1-60, warnDays 2-90, critDays 1-60 and fewer than warnDays, backupAge.days 1-60, quietHours.start and end different) |
| `GET /api/alerts/push/key` | `{ publicKey }`: the VAPID key (base64url) for `pushManager.subscribe` |
| `POST /api/alerts/push/subscription` | Body: `PushSubscription.toJSON()`. Only `https` endpoints of FCM, Mozilla, Apple and WNS push services are accepted (`400` otherwise); at most 20 devices, the oldest is dropped |
| `DELETE /api/alerts/push/subscription` | Body `{ endpoint }`. `{ removed: boolean }` |
| `POST /api/alerts/push/status` | Body `{ endpoint? }`. `{ subscribed: boolean, devices: number, list: { id, device, createdAt, current }[] }`, newest first: `device` is a label such as `Android Chrome` (`Unknown device` for older entries), `createdAt` epoch ms (0 unknown), `current` marks the given `endpoint`. Never endpoints or keys (POST so the endpoint stays out of URLs and logs) |
| `DELETE /api/alerts/push/devices/:id` | Removes one device of the list. `{ ok: true }`; `404` unknown id |
| `DELETE /api/alerts/push/devices` | Removes all. `{ removed: number }` |
| `POST /api/alerts/test` | Body `{ endpoint? }`: a test push to that device, or to all. `{ sent, failed, removed }`; `409` when no device (or not that one) is subscribed |

More than 3 from one check go out as one push, "4 new alerts", or "4 alert updates" when any of
them is not a newly opened alert. A push payload is JSON `{ title, body, url }` and nothing else; with several hosts the title
starts with the host's name, and `url` always carries `?host=<id>`. Subscriptions the push
service reports as gone (`404`/`410`) are removed, and all of them at the first start after
`APP_PASSWORD`, `SESSION_SECRET` or a sign-in setting changed. These routes are app state, not Proxmox
changes, so `READ_ONLY=1` does not refuse them; that includes acknowledge, snooze, dismiss and
mute, which change only PocketPVE's own alert state.

**Storage filling up** (`storageForecast`, defaults on, warning within 14 days, critical
within 3): raised when a storage's [forecast](#storage-forecast) reaches 100 % within
`warnDays`/`critDays` ("Storage local-lvm full in about 2 days"). Once open it stays open
until the date is more than 2 days past `warnDays`, and critical until it is more than 2 days
past `critDays`, so a date hovering around a threshold does not flap. A steady storage
clears it; "not enough data", an inactive storage or a failed RRD read never opens or clears
anything. Every host, every active storage; key `storagefc:<node>/<storage>`.

**Backups** (read from [backup coverage](#backup-coverage) every 10 minutes per host, with
`days` = `backupAge.days`): `backupAge` (default on, 2 days) warns when a guest's newest backup
is older than `days`, or there is none ("files not backed up in 3 days", "test has no
backup"); templates never count. `backupDegraded` (default on) raises one alert per disk that
holds the only backups of some guests and has SMART trouble (any reallocated, pending or
uncorrectable sector, media errors: warning; SMART health failing: critical): "Only backups of
27 guests are on failing disk sda". Both clear after 2 clear checks; a backup storage that could
not be read holds `backupAge` (as does, for a guest on an offline node with backup storage of
its own, having no recent backup elsewhere), and unknown disks (no SSH, no mapping) hold `backupDegraded`.
Keys `backupage:<type>/<vmid>` and `backupdisk:<serial>`. A failed job run (vzdump without a
guest) stays a `taskFailed` alert, titled "Backup job failed on <node>" and, when the job runs
before it on that node failed too, ", 3 runs in a row".

`POST /api/host/sensors/install` installs lm-sensors on the selected host over SSH with a fixed
command (`DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends lm-sensors`;
nothing from the request reaches the command). Concurrent requests share one run. Answers the fresh
`GET /api/host/sensors` result, `400` without `SSH_TARGET`, `403` in read-only mode and `502` with
the last line ssh printed when the install fails.

### Quiet hours

`settings.quietHours` (default off, `22:00` to `07:00`), in the server's local time; the
start is included, the end is not, and an end before the start crosses midnight. During them
only notifications that are critical go out, by push and on every channel, plus recovery from
`unreachable`; warnings and all other resolves are held. Alerts are created and listed as
usual. A held warning that turns critical goes out at once and is not repeated later.

The first check after quiet hours sends one message (channel `event: "quiet"`, a push to
`/alerts`): held alerts still open, how many opened and closed unsent, and which already
announced alerts resolved. Alerts acknowledged, snoozed, muted or dismissed meanwhile (or
whose rule was turned off) are left out, and nothing is sent when nothing is left. Each
channel's `minSeverity` applies, and resolves of announced alerts are listed only with
`sendResolved` (push: `notifyResolved`). Held alerts are kept in `alerts.json` (at most 500),
so a restart neither loses nor repeats the message. Test sends, the daily summary and agent
approval and token notices are never held.

### Notification channels

Besides Web Push the server sends alerts itself to ntfy, Telegram, Gotify, email (SMTP) and a
webhook, any number at once (one of each). Settings and secrets are in
`DATA_DIR/channels.json` (mode 600, atomic, apart from `alerts.json`); a damaged file is
never overwritten: the server logs it, channels stay off and writes answer `503`.

**Secrets never leave the server.** Secret fields are written in `secrets` and read back only
as `true`/`false`. On write, per secret: a string replaces it, `null` (or `""`) clears it, a
missing key keeps it. A secret stays with the server it was entered for: when the origin of
`server`/`url` or the mail `host` changes, the stored token, password or header value is
forgotten unless a new one comes along (a channel that is on answers `400` for it), also
when it was saved before any server was set, so
pointing a channel elsewhere cannot read it out. The ntfy `topic` and the webhook `url` are
fields you write that are never read back: a channel reports `topicSet`, or `urlSet` and
`target` (scheme and host only). A missing key keeps them, and the topic is forgotten with
the server like a token. The webhook's `hmacKey` is never sent and stays. Delivery errors are reported as fixed-form details (`HTTP 401`,
`timeout`, `network error (ECONNREFUSED)`, `SMTP 535`, `EAUTH (login refused)`), never a
server's reply text, a URL or a token. Bodies are never logged.

A channel is
`{ kind, name, enabled, minSeverity: "warning" | "critical", sendResolved, secrets: { <name>: boolean }, missing: string[], last: { at, ok, detail?, test? } | null, ...fields }`
(`missing`: what it still needs to send, such as `topic` or `secrets.botToken`; `enabled`
cannot be set while something is missing). A secret that is sent in a header (`token`,
`appToken`, `headerValue`) is refused when it holds a character above Latin-1. Fields and secrets
per kind:

| `kind` | Fields | Secrets |
|---|---|---|
| `ntfy` | `server` (default `https://ntfy.sh`), `topic` (`[A-Za-z0-9_-]{1,64}`), `auth: "none" \| "token" \| "basic"`, `username`, `tags` (at most 10) | `token`, `password` |
| `telegram` | `chatId` (number, `-` for groups, or `@channel`) | `botToken` |
| `gotify` | `url` | `appToken` |
| `email` | `host`, `port` (587), `security: "starttls" \| "tls"`, `username` (empty: no login), `from`, `to` (comma separated, at most 10) | `password` |
| `webhook` | `url`, `headerName` (optional secret header) | `headerValue`, `hmacKey` |

`ntfy`, `gotify` and `webhook` also have `lan` (default false). URLs must be `https://`
without a user name, password or `#`; `http://` only with `lan: true`.

**Where the server may connect.** Every channel request (Telegram too) goes through one
guard (`server/src/alerts/channels/egress.ts`) that checks the addresses DNS returned, on
each connection, so a name that later resolves elsewhere is checked again:

- `https://` to public and private addresses; `http://` only with `lan`, and then only to a
  private address;
- private means 10/8, 172.16/12, 192.168/16, 100.64/10 (Tailscale and CGNAT) and fc00::/7.
  They are allowed on purpose: a self-hosted ntfy or Gotify on the LAN or tailnet is the
  usual setup, and those hosts are reachable from this server anyway;
- never loopback (127/8, ::1, `localhost`), link-local (169.254/16 including the cloud
  metadata address 169.254.169.254, fe80::/10), unspecified, multicast, broadcast,
  reserved, benchmark, NAT64 or documentation ranges, or the metadata addresses inside the
  private ranges (100.100.100.200, fd00:ec2::254, fd20:ce::254), also IPv4-mapped. Such a target fails
  with `blocked address`, without retries.

Redirects are never followed (a 3xx fails as `HTTP 301 (redirect not followed)`). Connecting
times out after 5 s and the whole request after 10 s. A response body is not read: only the
status and `Retry-After` are used, and of a `429` without that header the first 2 KB, for
Telegram's `retry_after` number. The SMTP connection is checked
the same way, so a mail relay on this very machine has to be named by its LAN address.

| Route | Notes |
|---|---|
| `GET /api/alerts/channels` | `{ appUrl, channels: Channel[], summary: { enabled, time, channels, lastDate, last }, ping: { enabled, lan, urlSet, target, last } }` |
| `PUT /api/alerts/channels` | `{ appUrl?, summary?: { enabled?, time?: "HH:MM", channels?: kind[] } }`. `appUrl` is the address phones open the app at; messages link to `appUrl + alert.url` (empty: no links). Answers the `GET` shape |
| `PUT /api/alerts/channels/:kind` | Partial channel (`enabled`, `minSeverity`, `sendResolved`, fields, `secrets`). `400 { message, errors }` per field (`topic`, `secrets.botToken`); unknown fields are refused. Answers the `GET` shape |
| `DELETE /api/alerts/channels/:kind` | Forgets the channel's settings and secrets (and takes it out of the summary) |
| `POST /api/alerts/channels/:kind/test` | One attempt, no retries, also while the channel is off. `{ ok: true, view }`; `502 { message: "failed: HTTP 401" }`; `409` while fields are missing; `429` for a second test of the same channel within 5 s, or more than 10 tests (summary included) in 10 minutes |
| `PUT /api/alerts/ping` | `{ enabled?, lan?, url?: string \| null }`, the [outage ping](#outage-ping); `url: null` forgets it. `400 { message, errors }`. Answers the `GET /api/alerts/channels` shape |
| `POST /api/alerts/ping/test` | One ping now, also while off. `{ ok: true, view }`; `502 { message: "failed: HTTP 404" }`; `409` without a URL; `429` as for channel tests |
| `POST /api/alerts/summary/test` | Sends the daily summary now to its chosen channels that are complete (on or off). `{ sent, failed: { kind, detail }[], skipped, view }`; `502` when all failed, `409` with no channel, `429` as for channel tests |

**Delivery.** Every notification the checker makes goes to each enabled channel whose
`minSeverity` it reaches. Resolves go only to channels with `sendResolved` (also when the
push setting `notifyResolved` is off); recovery from `unreachable` always goes, and
acknowledged or snoozed alerts never send a resolve. More than 3 messages for one channel
from one check become one ("5 alert updates"). Each message is tried up to 4 times (3
retries, after about 2, 6 and 15 s) for network errors, timeouts, `408`, `429`, `5xx` and
SMTP `4xx`; any other answer fails at once. Each attempt times out after 10 s
(email: 10 s per step, and 60 s for the whole session). When a `429` or `503` asks for a longer
wait, the retry waits that long, at most 60 s. Channels run independently and the checker never
waits for them; one channel sends one message at a time, in order, and at most 20 wait (the
oldest are dropped past that).

- **ntfy**: `POST <server>/` with JSON `{ topic, title, message, priority, tags, click }`
  (JSON, so titles need no header encoding). Priority 5 for critical, 4 for warnings, 2 for
  resolves, 3 for tests and the summary; the first tag is an emoji (`rotating_light`,
  `warning`, `white_check_mark`). `Authorization: Bearer <token>` or `Basic`.
- **Telegram**: `POST https://api.telegram.org/bot<token>/sendMessage`
  `{ chat_id, text, disable_web_page_preview: true }`, plain text (no `parse_mode`).
- **Gotify**: `POST <url>/message` with `X-Gotify-Key: <token>`,
  `{ title, message, priority (8 critical, 5 warning, 2 resolve), extras: { "client::notification": { click: { url } } } }`.
- **Email**: nodemailer; STARTTLS is required in `starttls` mode (`requireTLS`), TLS 1.2 or
  later; subject `[critical] <title>` or `[warning] <title>`, plain-text body with the link.
- **Webhook**: `POST <url>`, `Content-Type: application/json`, `X-PocketPVE-Event: <event>`,
  the optional secret header, and with a signing key `X-PocketPVE-Timestamp: <epoch s>` and
  `X-PocketPVE-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`. Body:

  ```json
  {
    "event": "open",
    "severity": "critical",
    "title": "Storage local-lvm at 96%",
    "body": "local-lvm on proxmox is 96% full (…)",
    "url": "https://pve.example.com/storage/local-lvm?host=home",
    "path": "/storage/local-lvm?host=home",
    "alert": { "id": "home/storage:proxmox/local-lvm@m3x…", "rule": "storage", "host": "home", "hostName": "Home", "firstSeen": 1795190000000, "resolvedAt": null },
    "sentAt": 1795190000000
  }
  ```

  `event` is `open`, `escalate`, `resolve`, `remind` (a snooze ran out), `batch`, `summary`,
  `quiet` (after quiet hours) or `test` (`alert` is null for the last four). `url` is null without `appUrl`.

**Daily summary.** At `summary.time` in the server's time zone (checked every 30 s), once
per day, to the chosen channels that are on. The date of the last one is saved, so a
restart neither repeats nor skips it; turning it on (or moving it) to a time already past
today starts tomorrow. It is "PocketPVE daily: all good", or per host: open alerts that
count, backups (`vzdump`) that failed in the last 24 h, storages whose forecast reaches
100 % within 14 days, and open SMART alerts (also acknowledged or snoozed ones). It is
built from the checker's state and the forecast cache: it reads nothing from Proxmox.

#### Outage ping

A "dead man's switch" for when the server or its host dies: a URL of a monitor that runs
elsewhere (healthchecks.io, an Uptime Kuma push monitor), requested with `GET` after every
completed alert check, so about once a minute. The monitor alerts when the pings stop. A
check that hangs or fails inside sends none; a Proxmox host that does not answer does not stop
them, and they need no rule or channel to be on. Never two at once; 10 s timeout; the channel
egress rules above (`http://` only with `lan`, redirects not followed). The URL is stored with
the channel secrets and never sent back: `urlSet`, and `target` (scheme and host only). A
failing ping is logged when it starts and when it recovers, and sends no notification.
`last` is `{ at, ok, detail?, test? }`.

**Activity log.** `settings.ping` (changed field names), `ping.test`, `channel.update` (with `channel` and `changed`: the names of the fields
and secrets that changed, never a value), `channel.remove`, `channel.test` (failed tests
with the fixed-form detail), `settings.notify` (`appUrl`, `summary`) and `summary.test`, all
of kind `settings`.

## Overview

`GET /api/overview` summarises every configured host at once, for the "All hosts" Home. It
ignores `X-PocketPVE-Host`. The server reads all hosts in parallel, each under one 3 s
deadline: `cluster/resources` first (a host that fails or misses the deadline is down), then
`nodes/<node>/status`, the reboot-required check and, for stopped guests, their `onboot`
flag from the guest config (read again after 60 s, or at the next call after the app wrote that
config). Proxmox has no list of these flags, so that is one read for each guest: sent together on
two connections to a single node, 3 at a time to a cluster. The `onboot` reads run in the
background: an answer waits for them up to 250 ms when it starts them or when a guest has never
been checked, and otherwise uses the last flags. What they find is in the next answer, also in a
cached one. `cluster/resources` and the node status may come from the host's shared read cache
(at most 2.5 s old); the reboot check's last answer is used while a newer one is read over SSH.
The answer is cached for 5 s and concurrent calls share one run.

A host that was down at its last read is retried in the background, one retry at a time, and
the answer does not wait for it: unless the retry has ended by the time the other hosts are
read, the last `error` is sent again (`alerts` and `wol` are current). When that result is
more than 15 s old, the retry gets up to 150 ms first, and is waited for to its end when the
host has answered in that time. With several hosts the server also reads the overview once when
it starts. Once a retry finds the host up, the
cached answer is dropped, so the next call shows it.

```
{ generatedAt: number,
  hosts: (
    { id, name, ok: true, node: string | null,
      cpu: number | null,                         // 0..1
      mem: { used, total } | null, rootfs: { used, total } | null, uptime: number | null,
      guests: { running, total },                 // templates not counted
      nodes: { online, total },                   // cluster nodes; total 1 on a standalone node
      guestList: { type, vmid, name?, status, cpu?, mem?, maxmem? }[],
      alerts: { open, critical, items: { id, rule, severity, title, url, firstSeen }[] } | null,
      rebootRequired: boolean | null,             // null: unknown or no answer in time
      storages: { storage, node, used, total }[], // above 85 % full, fullest first
      stoppedOnboot: { type, vmid, name? }[] | null,
      soonestFull: { storage, node, daysTo100, full100At, bytesPerDay } | null }
  | { id, name, ok: false, error: string, wol: boolean, alerts: … | null }
  )[] }
```

- `alerts` comes from the alert checker's state (null when alerts are off): `open` and
  `critical` count the host's alerts that need attention, exactly `open` of `GET /api/alerts`
  (acknowledged and snoozed alerts are neither counted nor listed); `items` the first 10 of
  those, critical first. Their `url` carries `?host=<id>` like `GET /api/alerts`.
- `stoppedOnboot` lists stopped guests set to start at boot that do not already have an open
  `guestStopped` alert, and whose stop is not acknowledged, snoozed or muted. It is null (unknown)
  when no such guest is known but not every stopped guest has been checked in the last 5 minutes, as
  in the first answers after a start. Empty means that all were checked. A list with entries may still
  be incomplete while the reads go on.
- A slow node status or reboot check leaves its fields null; it does not make the host down.
- `soonestFull` is the growing storage that fills up first, from the cached [forecasts](#storage-forecast)
  only: the overview never waits for an RRD read (it starts one in the background), so it
  is null right after a server start and until a storage grows.
- `wol` on a down host says whether it has Wake-on-LAN, so the card can offer "Wake host"
  ([Wake-on-LAN](#wake-on-lan)); the MAC address and relay are never sent.

## Guest search

`GET /api/guests/find` lists the guests of every configured host, for the app's search. It
ignores `X-PocketPVE-Host` and is not open to agent tokens.

```
{ guests: { host, type, vmid, name?, status, node, tags?, template: boolean, addresses?: string[] }[],
  unanswered?: string[], partial?: true }
```

The guests come from each host's `cluster/resources` through the shared read cache (at most
10 s old). A host that is known to be down (its last read here or for the [overview](#overview)
failed) is left out without waiting and read again in the background; any other host is waited
for 1.5 s at most. `unanswered` has the ids of the hosts left out.

With `?addresses=1`, running guests carry their addresses (IPv4 first): containers from
`lxc/<vmid>/interfaces`, VMs from the guest agent, without loopback, link-local and
container-bridge addresses (`server/src/addresses.ts`); only real IP addresses count, from at most
64 interfaces and 256 addresses a guest. They are read two at a time per host, and each guest is
asked again only when its last answer (a refusal or a silent agent too) is 5 minutes old. The
search waits up to 4 s for guests without an answer from the last hour; for the others it waits
0.25 s and otherwise lists the addresses from their last answer. `partial: true` means that reads
are still under way, so some addresses are missing or up to an hour old. Asking again gets what
has arrived since and starts no second read; the app does so while the search is open, every 0.5 s
for 5 s and then every 1.5 s, for a minute at most. Addresses of stopped guests are not listed.

## Storage forecast

`GET /api/forecast/storage` (the selected host, `X-PocketPVE-Host`):
`{ storages: { node, storage, trend, bytesPerDay, at, used, total, full90At, full100At, daysTo90, daysTo100, spanDays, checkedAt }[] }`
for every active storage in `cluster/resources`. `trend` is `"growing"`, `"steady"` or
`"unknown"` (not enough data); `bytesPerDay` is the fitted rate (null when unknown, may be
negative); `at`/`used`/`total` the newest RRD sample (epoch s, bytes); `full90At`/`full100At`
(epoch s) and `daysTo90`/`daysTo100` only when growing, 0 when already there; `checkedAt`
(epoch ms) is when the RRD was read. `502`/`5xx` as the passthrough when `cluster/resources`
fails; a storage whose RRD cannot be read (and that has no earlier forecast) is left out.

The server reads `nodes/<node>/storage/<storage>/rrddata?timeframe=month&cf=AVERAGE` (fields
`time`, `used`, `total`; half-hourly averages) at most once an hour per storage, one request
at a time per host, and retries a failed read after 5 minutes. The alert checker, the
overview and this route share that cache (in memory; a restart reads again).

Method (`server/src/forecast.ts`, a pure function):

1. Samples without `used` or a positive `total` (RRD gaps) are skipped; the last 30 days are kept.
2. Daily medians, counted back from the newest sample: something that lives for a few hours
   (a backup being written) does not move the trend. A single day far above both neighbours
   that are level with each other is dropped.
3. A day-to-day drop of more than 1 % of the size is a one-off cleanup, so the series is
   split there; jumps up stay (on a thin pool a new disk is real growth).
4. One slope for all pieces, each with its own level (least squares within the pieces),
   then one pass that drops days far off the line (4 × the median absolute deviation) and
   fits again. This runs over the 30 days weighted to the last week (half-life 7 days) and
   over the last 7 days alone; the steeper of the two whose slope is clearly positive (at
   least 2 standard errors) wins, so growth that started recently is not averaged away.
5. The dates run from the newest sample at that rate. Less than about 6 days of history is
   "unknown"; no clearly positive slope, growth under 0.02 % of the size a day, or full
   more than 3 years out is "steady".

LVM thin pools: PVE's `lvmthin` plugin already reports the pool's data usage as `used`
(the RRD has no metadata column), so thin pools need nothing special. The app shows the
forecast on the storage screen (with a dashed projection on the week, month and year
charts), "full in ~N d" on storage rows and Home meters under 60 days, and the soonest-full
storage on each host card of the all-hosts Home.

## Backup coverage

`GET /api/backups?days=2&fresh=1` answers, for the selected host, when each guest was last
backed up, where, by which job, what is left out and what is at risk. `days` (1-90, default 2)
is the age after which a guest counts as `stale`; `fresh=1` skips the cache. The server reads
`cluster/resources`, `storage`, `cluster/backup` (and the `included_volumes` of as few jobs as
take every guest: what is left out of a guest's backup is the same for each job, so another one is
asked only when one fails; and `pools/<id>` for the pool of a job that `cluster/resources` does not
list), the backup content of every enabled storage that allows `backup`
on every online node (a shared storage once), and `nodes/<node>/tasks?typefilter=vzdump`; it
reads the logs of the newest 4 job runs per node (a finished log is kept for good). At most 2 of
these reads run at once on one node, and 3 through one host. What was read is cached for 60 s per
host and serves every `days`; concurrent callers share one read. `fresh=1` starts a new read and
drops everything cached for the host; a read that was already running is neither reused nor cached.
`fresh=backups` does the same but keeps what is known of the disks: the app asks for it after
changing backups, jobs or what a storage may hold.

Disks: for the host's own node, a dir storage's `path` is mapped to its mount with a fixed
`findmnt -rn -o SOURCE,TARGET` over SSH (`SSH_TARGET`; nothing from the request reaches the
command), then to whole disks with `nodes/<node>/disks/list?include-partitions=1` (a
partition's parent) and `disks/lvm` (an LVM volume's physical volumes); lvm/lvmthin storages
map through their `vgname`. SMART comes from `disks/smart`. Read every 30 minutes. Without SSH,
on other cluster nodes, or for ZFS and network storages the device is `null` (unknown, never
"healthy") and `deviceNote` says why when nothing could be mapped.

`{ checkedAt, staleDays, complete, unreadPools, deviceNote, failStreak, failRun, summary, guests, orphans, storages, runs }`:

- `guests[]`: `{ vmid, type, name, node, template, last: { at, size, storage, node, volid } | null, lastAttempt: { at, ok, error?, upid } | null, count, bytes, storages, copies, jobs, excludedBy, excludedVolumes: { id, name, reason }[], stale, unread, unknown, noJob, jobUnknown, singleCopy, onDegradedOnly, ageDays, skipped }`.
  `skipped`: marked "no backup needed" (below); its backups are listed, but none of `stale`,
  `unknown`, `noJob`, `jobUnknown`, `singleCopy` and `onDegradedOnly` is set. `summary.skipped`
  counts them.
  `unread`: its node is offline and has backup storage of its own (not shared), which was not
  read. `unknown`: `unread` and no backup newer than `days` elsewhere; such a guest is neither
  `stale` nor backed up, and an `unread` one is never `singleCopy`. `jobUnknown`: no job selects
  it as far as could be read, but a pool job's pool could not be; it is then not `noJob`.
  `summary.unknown` counts the `unknown` guests.
  `last` is the newest backup volume (`ctime`, epoch s); `lastAttempt` the newest outcome in
  the task history (a one-off backup, or the guest's line in a job log: "Finished Backup of
  VM n" / "ERROR: Backup of VM n failed - why", read only from the start of a line). `copies` counts distinct places: storages on
  the same disk(s), or with the same path, count once (the same file listed through two such
  storages counts once too). `jobs` are the enabled jobs that select it; `excludedBy` the
  all-guests or pool jobs whose `exclude` names it; `excludedVolumes` what a job leaves out
  (`disabled`: a disk or mount point with `backup=0`; `not a volume`: a bind mount). Templates
  are listed but never flagged. The temporary guest of a [backup test](#backup-tests) is left out.
- `orphans[]`: `{ vmid, volumes, bytes, last }`, backups of guests that no longer exist
  (each volume carries `protected`).
- `storages[]`: one per storage and node: `{ storage, node, type, path?, content, allowsBackup, shared, disabled, backups, bytes, device: { source, disks: { devpath, serial, model?, health, reallocated?, pending?, uncorrectable?, mediaErrors?, problems: string[] }[] } | null, degraded, sameDeviceAs, readable }`.
  `degraded`: a disk under it reports SMART health other than PASSED/OK, or any reallocated,
  pending or uncorrectable sector or media error.
- `runs[]`: vzdump tasks, newest first: `{ upid, node, starttime, endtime?, status?, user?, ok, vmid, failed: { vmid, ok, error }[], guests }`;
  `vmid` is null for a job run, `guests` the number of guests its log mentions (null when not read).
- `unreadPools`: pools of enabled jobs that could not be read (a pool that no longer exists
  has no members and is not listed).
- `failStreak`: job runs of one node in a row, newest first, that ended with an error; the node
  with the most. `failRun`: `{ node, upid }` of its newest run, null when `failStreak` is 0.
- `complete`: false when a backup storage on an online node could not be read (then ages and copies may be understated).

`GET /api/backups/skipped` answers the guests of the selected host that need no backup:
`{ guests: { type, vmid, name? }[] }`. `POST /api/backups/skipped` with
`{ guests: { type, vmid }[], skip }` marks them (`skip: true`) or takes the mark off, and answers
the new list. It also closes their open `backupAge` alerts, and none opens while the mark is there.
Nothing in Proxmox changes, so it works with `READ_ONLY`. 404 when a guest to mark does not exist,
503 without a writable `DATA_DIR`. The mark goes with the guest's name: it is dropped when the
guest is deleted or renamed, so that a new guest with the same id is not left without warnings.
Agent tokens cannot use either.

## Backup tests

`/api/backup-tests`, for the selected host: restore a backup to a temporary guest, start it,
watch it, delete it ([what it checks](features.md#testing-a-backup)). Session only (agent
tokens get 403); writes need the CSRF header like any other.

- `GET /` answers `{ available, reason, active, leftovers, results, last }`. `active` is the
  running test `{ id, node, type, volid, sourceVmid, sourceName, backupTime, storage, vmid,
  name, phase, cancel, watchUntil?, ... }` with `phase` one of `restore`, `secure`, `start`,
  `watch`, `stop`, `delete`; `leftovers` are tests whose temporary guest is still there
  (`phase: "leftover"`, `leftover` says why). `results[]`, newest first and one per backup:
  `{ volid, vmid, type, backupTime, at, outcome: "passed"|"failed"|"unsafe", message, ranSeconds, agent: "answered"|"silent"|"none"|"unchecked" }`.
  `last` is how the newest test ended, `cancelled` included.
- `GET /plan?node&volid[&storage]` reads the backup and the cluster and answers what a test
  would do: `{ planId, blocked, type, vmid, name, storage, storages: { storage, avail, fits }[], spaceNeeded, memoryNeeded, memoryAvailable, memoryReserve, ... }`.
  `planId` is null when `blocked` says why. A plan is kept for 15 minutes.
- `POST /` `{ planId }` starts it (201). 409 when the plan is out of date (the id was taken,
  or less space or memory is free), another test runs on the host, or it is blocked; 503
  without a writable `DATA_DIR`.
- `POST /:id/cancel` stops the test and cleans up. `POST /:id/retry` tries the cleanup of a
  left-over guest again. `POST /:id/forget` drops the record and deletes nothing.

The Proxmox calls of one test: `POST nodes/{node}/{qemu|lxc}` (restore with `unique=1`,
`onboot=0` and the temporary name), `GET` then `PUT .../config`, `GET .../pending`,
`POST .../status/start`, `GET .../status/current`, `POST .../agent/ping`,
`POST .../status/stop`, `DELETE nodes/{node}/{type}/{vmid}?destroy-unreferenced-disks=0&purge=0`.
State is written to `DATA_DIR/restore-tests.json` before each step; after a restart the server
does not resume a test, it cleans up.

## Wake-on-LAN

These name the host in the path, so they work on any host, not just the one in
`X-PocketPVE-Host` (a stale header is still answered `400` by the host middleware, as for
the other [routes of one host](#hosts)).

| Route | Notes |
|---|---|
| `POST /api/hosts/:id/wake` | Sends a magic packet to the host's configured MAC address. `200 { sent: true, method: "local" \| "relay", tool?: "etherwake" \| "wakeonlan" \| "python3" }` once it has left (from this server by UDP broadcast, or from the `via` relay over SSH). `403` in read-only mode (and without the CSRF header), `404` for an unknown host id, `400` when the host has no `wol` configured, `502 { message }` when the send failed (with ssh's last line for a relay). Concurrent requests for one host share one send. The body is ignored: nothing from the request reaches the packet or the relay command. |
| `GET /api/hosts/:id/status` | `{ online: boolean }`: whether PVE on that host answers `GET version` within 4 s (any HTTP answer counts; only a network failure or timeout is `false`). `404` for an unknown id. |

"Sent" only means the packet left: Wake-on-LAN has no reply. The web app then polls
`status` every 5 s until it says `online: true` or 3 minutes pass, and refreshes the
session and the host's data when it does.

## Activity log

What was done through PocketPVE, and when: written by the server to
`DATA_DIR/activity.jsonl` (JSON Lines, mode 600, append only) unless `ACTIVITY_LOG=0`.

Recorded:

- every non-GET under `/api/pve/*` that a signed-in session sends and that reaches the
  guards: host, method, PVE path (no query string), node, guest (type, vmid, and its name
  when the server has a recent `cluster/resources`), the answer's status, the PVE error
  message on failure, and the UPID when the answer is one (a UPID-shaped string; no other
  part of a PVE answer is read);
- console and shell sessions (`/api/console/term` and VNC): one event when the websocket
  opens and one when it closes, with kind (`node`, `upgrade`, `ct-upgrade`, `lxc`, `qemu`, `vnc`),
  node, guest, host and how long it was open. The upgrade terminal is `term: "upgrade"`, a container's `term: "ct-upgrade"`;
- checking a container for updates (`guest.apt-update`, with the container's name);
- sign-in success (with `password`, `password+2fa`, `passkey` or `oidc`, the last with the
  user's e-mail or subject as `user`) and failure (`401` and `403`, `400` from a passkey
  sign-in, and a refused OIDC callback that has a valid transaction cookie, with its reason),
  with the client address from `X-Forwarded-For` when the peer is loopback or in
  `TRUSTED_PROXIES`, as for the rate limit. Rate-limited attempts (`429`) and "a code is
  needed" answers to a change in Settings are not recorded. Sign-out, and signing out all other devices;
- a right password answered with "a code is needed" at sign-in or unlock
  (`password.code-asked`; the sign-in or unlock that follows with the code is its own entry);
- passkeys added, renamed and removed (with the passkey's name), TOTP turned on or off,
  new recovery codes;
- a right password entered in Settings where nothing above records it: the first step of adding a
  passkey or codes (also when it answers `409`), and any change that then asks to verify first
  (`password.check`; never the password);
- app lock: `lock` (lock now), `unlock` (with its method; failures too) and
  `lock.settings` (with `minutes`);
- alert actions (`ack`, `unack`, `snooze` with its duration, `unsnooze`, `dismiss`, `mute`),
  with the alert id and title and the host it belongs to;
- alert settings changes (the names of the keys sent, never their values);
- push devices added and removed (`push.subscribe`, `push.remove`, `push.remove-all`), with
  the device family (`fields.pushDevice`) or how many (`fields.count`), never an endpoint;
- Wake-on-LAN sends and the lm-sensors install;
- agent tokens made, changed, revoked and deleted (`agent.create` … `agent.delete`, with the
  token's name), and approvals: `approval.request`, `approval.approve`, `approval.deny`,
  `approval.expire`, `approval.cancel` (its token was revoked) and `approval.failed`
  (kind `agent`, with `fields.approval`, `fields.request` (the action) and `fields.agent`).
  What an agent token does is recorded like a session's action, with `agent` set to the
  token's name, `device: "Agent"`, its address in `ip`, and `fields.approval` when it ran
  through an approval; its summary ends in "(agent “hermes”)".

Requests refused because there is no session or the device is locked (`401`, `423`) are not
recorded. So that nobody can push the history out of the log, failed sign-ins and OIDC
callbacks share one budget with what a locked device gets refused (and its sign-outs) and with
`password.code-asked`: 30
events an hour from all clients together. Past that they are only counted, and one
`signin.refused` event ("N more refused sign-in attempts", `fields.count`) is written when the
hour ends. The refused requests (`4xx`) of each agent token have the same budget, summed up in
an `agent.refused` event. Successful sign-ins and what a signed-in user does are always recorded.

Every event of a session names the device: the User-Agent family ("Android Chrome", "iPhone
Safari"), the client address (`ip`) and a 6-character session id. The id is an HMAC of a random `sid` that the session cookie
gets at sign-in and keeps when it rolls over. The cookie and the raw User-Agent are never stored.

**What is never stored.** Request bodies are not copied: each action keeps only its own
short list of parameter keys (a snapshot its `snapname`, a backup its `vmid`, `storage`,
`mode`, a migration its `target`, a node reboot its `command`; see `PVE_ACTION_FIELDS` in
`server/src/activity/redact.ts`), scalar values only, each cut to 64 characters, as are
names taken from the path. Keys that look like secrets (`password`, `code`, `token`, `secret`,
`response`, `key`, `ticket`, `endpoint`, …) are refused even if listed. A config change
records the names of the keys it touched (`cores, memory`), not their values. Error
messages are cut to 200 characters. Reads (`GET`) are not recorded.

**Writes never slow or fail a request.** An event is built after the answer is ready and
appended in the background, batched; a write error is logged once a minute and dropped.
The newest 2,000 events are also kept in memory.

**Retention.** The file is rotated at 5 MB: `activity.jsonl.1` … `.3` are kept and the
oldest is deleted, so at most 20 MB, which is roughly 50,000 to 100,000 events (months to
years for one household). To clear the log, stop the server and delete the files.

| Route | Notes |
|---|---|
| `GET /api/activity?host=&kind=&q=&before=&limit=` | Newest first. `{ enabled: true, events: Event[], nextBefore: number \| null }`; pass `nextBefore` as `before` for the next page (`null`: no more). `host` is a host id; `kind` one of `power`, `config`, `backup`, `console`, `auth`, `settings`, `alert`, `agent` (or a comma list); `q` matches the summary, guest id and name, path, node, device, session and recorded fields (case-insensitive); `limit` 1-200, default 50. Not tied to `X-PocketPVE-Host`. `{ enabled: false, events: [], nextBefore: null }` when `ACTIVITY_LOG=0` or `DATA_DIR` is not usable. |
| `GET /api/activity/export` | Every event, oldest first, as JSON Lines (`application/x-ndjson`, `Content-Disposition: attachment`), without the `summary`. `404` when the log is off. |

An event: `{ id, ts, kind, action, ok, status?, host?, hostName?, device?, session?, agent?, ip?,
method?, path?, node?, guest?: { type, vmid, name? }, upid?, fields?, error?, durationS?,
summary }`. `id` increases across restarts; `ts` is epoch milliseconds; `action` is a
stable name such as `guest.stop`, `snapshot.create`, `signin`, `console.open`;
`summary` is one plain line ("Stopped CT 112 media on Home lab"), written by the server
when the event is read.

## Agent tokens

Tokens for AI agents and bots; the full guide (scopes, limits, approvals, MCP, security
model) is [agents.md](agents.md). A request with `Authorization: Bearer <token>` is a token
request only: an unknown, revoked or expired token is `401` even when a session cookie came
along; it needs no `X-Requested-With`; it may reach only the routes listed in
[agents.md](agents.md#what-a-token-can-reach) (`403` otherwise); over its rate limit it
gets `429` with `Retry-After`. A token is `ppa_` and 43 base64url characters.

**The owner's routes** (a signed-in, unlocked session; `403` to a token):

| Route | Notes |
|---|---|
| `GET /api/agents` | `{ tokens: Token[], hosts: { id, name }[], scopes, approvalKeys, defaults: { approval, ratePerMin, approvalTimeoutMin }, pending }`. A token: `{ id, name, prefix, scope, hosts, guests, ratePerMin, approval, approvalTimeoutMin, createdAt, expiresAt, revokedAt, lastUsedAt, lastIp, status: "active" \| "expired" \| "revoked" \| "blocked" }` (never the token, its hash or who made it; `blocked`: the OIDC user who made it no longer passes the access rules) |
| `POST /api/agents` | Body `{ name, scope?: "read" \| "operate" \| "admin", hosts?: string[] \| null, guests?: { vmids: number[], tags: string[] } \| null, ratePerMin?: 1-600, approval?: { <key>: boolean }, approvalTimeoutMin?: 1-1440, expiresAt?: epoch ms \| null }`. `201 { token, secret }`: the only time `secret` is sent. Needs a factor verified in the last 5 minutes (sign-in, or `POST /api/lock/unlock` with a passkey or the password while unlocked), else `403 { message: "Verify it is you first", need: "verify", widens }`. `400 { message, errors }` per field. At most 50 tokens (`409`) |
| `PUT /api/agents/:id` | The same keys, partial. Answers the token. A change that widens it (scope, hosts, guests, rate limit, expiry later or none, an approval turned off) needs a fresh verification like `POST /api/agents` |
| `POST /api/agents/:id/revoke` | Ends it at its next request and cancels its pending approvals; it stays listed as `revoked`. Creating a token, raising its scope and revoking (or deleting a live one) notify the owner by push and every notification channel |
| `DELETE /api/agents/:id` | Removes it (revoked or not) |
| `GET /api/approvals` | `{ approvals: Approval[], pending }`, newest first: the pending ones and the last 200 decided. An approval: `{ id, tokenId, tokenName, hostId, hostName, action, summary, guest?, node?, paramKeys, params, method, path, status, createdAt, expiresAt, decidedAt, result: { status, upid?, data?, message? } \| null }` (`summary` like "reboot CT 112 jellyfin on proxmox"; `params`: every parameter as `{ name, value }`, in full; `value` is `null` for a password or token. `path` is whole too) |
| `POST /api/approvals/:id/approve` | Runs the stored request once and answers the approval with its `result` (`executed` or `failed`). `409` when it is no longer pending |
| `POST /api/approvals/:id/deny` | `409` when it is no longer pending |

Approval keys: `start`, `stop` (also suspend; stop, suspend and reset need the admin scope), `shutdown`, `reboot` (also reset), `snapshot`
(create), `backup`, `rollback`, `delete` (guest, snapshot, volume), `restore`, `network`,
`firewall`, `nodePower` (host reboot/shutdown, start/stop all, Wake-on-LAN), `alerts`
(acknowledge, snooze, dismiss) and `config` (anything else). By default all but `start`,
`snapshot`, `backup` and `alerts` wait.
Some actions wait when any of several keys does (the list is in [agents.md](agents.md#approvals)).

**The agent's routes** (a token only; `403` to a session):

| Route | Notes |
|---|---|
| `GET /api/agent/me` | `{ id, name, scope, hosts: { id, name }[], guests, ratePerMin, approval, approvalTimeoutMin, expiresAt }` |
| `GET /api/agent/approvals` | This token's approvals |
| `GET /api/agent/approvals/:id?wait=` | One of them (`404` for another token's). `wait` (0-60 s) holds the answer until it is decided. Status `pending`, `approved` (running), `executed`, `failed`, `denied`, `expired` or `cancelled` |
| `POST /api/mcp` | The MCP endpoint (Streamable HTTP, stateless, JSON answers; `GET`/`DELETE` answer `405`) |

A write that needs approval passes every check first and is then answered
`202 { approvalId, status: "pending", expiresAt, message }`; the owner's devices get a push (and every enabled notification channel the same text, as a
critical message) `{ title: "Approval needed", body: "Agent 'hermes' wants to reboot CT 112 jellyfin on proxmox", url: "/approvals?id=<id>" }`.
A write too long to be shown in full (more than 200 parameters, over 32,000 characters of them together, or a path over 2,000) is refused with
`413` instead of being held.
Approved requests run inside the server as the same token, through every check again.
Pending approvals are kept in memory: a restart drops them.

## Misc

The SPA (`dist/`): content-hashed files under `assets/` are sent with
`Cache-Control: public, max-age=31536000, immutable`; everything else (`index.html`, `sw.js`,
the manifest, icons, client routes) with `Cache-Control: no-cache` and a weak `ETag` (size and
modification time), so a revalidation is a `304`. A path that is no file is a client route and
gets `index.html`; one with a dot in its last part (`/storage/nas.local`) only for a navigation
(`Accept: text/html`), and never under `assets/` or with a file type of the build (`404`). Text files over 1 KiB are sent
brotli- or gzip-compressed (`Vary: Accept-Encoding`). `pnpm build` makes the compressed copies
(`.br` and `.gz` next to each file; asking for one by name is a `404`). The server uses a copy only
when it unpacks to exactly the file, and otherwise makes its own once in the background. The copies
that browsers asked for are kept in memory (at most 24 MB).

`GET /api/health` returns `{ ok: true }` without a session, under any `Host` (the one path
`APP_ALLOWED_HOSTS` does not cover).

`GET /api/health?requests=<id>,<id>` also says which of those requests arrived, answered or not:
`{ ok: true, received: id[] }` (with `Connection: close`). An id is 16 hex digits, chosen at
random by the client and sent with any `/api` request as `X-PocketPVE-Request`; the answer to that
request carries the header too, which tells the client that asking works. The server remembers
running ones and the last 2000 answered ones, in memory, and looks at 50 ids of a question. The
app asks when a read has had no answer for 1.5 s, on a connection without the cookie: a read that
never arrived (its connection died without a word) is sent again, at most 6 times and within its
normal time limit. One that arrived is left alone, and a write is never sent again.
