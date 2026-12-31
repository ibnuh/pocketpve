# AI agents and bots

PocketPVE can give an LLM agent (Claude Code, Claude Desktop, an n8n flow, a Telegram or
"hermes"-style homelab bot) access to your Proxmox hosts **without handing it a Proxmox
root token**. The agent gets a PocketPVE agent token instead. That token is limited to what
you choose, it is checked by the same server guards as the app, it waits for your approval
on a phone before anything risky runs, and everything it does is in the activity log.

There are two ways in, with the same token and the same rules:

- **MCP** (`POST /api/mcp`, Streamable HTTP): for MCP clients such as Claude Code and
  Claude Desktop. The tools are listed [below](#mcp-tools).
- **REST** (`/api/...` with `Authorization: Bearer ppa_…`): for scripts and bots. It is
  the app's own API ([app-api.md](app-api.md)), restricted to the routes listed under
  [What a token can reach](#what-a-token-can-reach).

**No shell.** There is no tool or route that runs a command. Agent tokens can never open a
console, a node shell, the upgrade terminal, a VNC or SPICE session, the QEMU monitor,
`sendkey`, the guest agent (`agent/exec`, `file-read`, `file-write`, passwords),
`nodes/<node>/execute`, backup file-restore, or Proxmox users, API tokens and ACLs (`access/*`).
This holds for every scope, admin included, and cannot be switched on.

**No probing of your network.** A read never waits for approval, so a token of any scope is refused
the reads that make the Proxmox node contact an address named in the request:
`nodes/<node>/query-url-metadata`, `nodes/<node>/query-oci-repo-tags`,
`nodes/<node>/scan/(nfs|cifs|pbs|iscsi|glusterfs)` and `cluster/acme/(meta|tos)`. A download onto a
storage is a write: it needs `admin` and waits for approval like any other change.

## Setup

1. In PocketPVE open **Settings > Agents > New token**.
2. Give it a name the agent will be known by ("hermes", "claude"), pick a scope
   ([Scopes](#scopes)), and optionally an expiry, the hosts and guests it may use, a rate
   limit and which actions need your approval ([Approvals](#approvals)).
3. Copy the token. **It is shown once**: PocketPVE keeps only a hash of it. The same screen
   shows ready-made MCP snippets with your server's address filled in.
4. Turn on push notifications on your phone (Settings > Notifications), or a notification
   channel (ntfy, Telegram, Gotify, email, webhook), so approval requests reach you. They go
   to every enabled channel as critical, whatever its minimum severity is set to.

In the examples below, `https://pocket.example.com` is your PocketPVE address and
`ppa_…` the token. Keep the token in an environment variable or a secret store, not in a
file you commit.

### Claude Code

```sh
claude mcp add --transport http pocketpve https://pocket.example.com/api/mcp \
  --header "Authorization: Bearer $POCKETPVE_TOKEN"
```

(add `--scope user` to have it in every project).

Or in a project's `.mcp.json` (Claude Code expands `${VAR}` from the environment; use your own
variable name, not one of Claude's own credential variables):

```json
{
  "mcpServers": {
    "pocketpve": {
      "type": "http",
      "url": "https://pocket.example.com/api/mcp",
      "headers": { "Authorization": "Bearer ${POCKETPVE_TOKEN}" }
    }
  }
}
```

Then ask, for example, "which of my guests are stopped?" or "snapshot CT 112 before I
upgrade it".

### Claude Desktop

Use the `mcp-remote` bridge (needs Node.js). It connects from your own computer, so a
PocketPVE on your LAN or tailnet works. In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "pocketpve": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://pocket.example.com/api/mcp", "--header", "Authorization:${POCKETPVE_AUTH}"],
      "env": { "POCKETPVE_AUTH": "Bearer ppa_…" }
    }
  }
}
```

(`Authorization:${…}` without a space, with the space inside the variable: Claude Desktop
does not escape spaces in `args`.) Restart Claude Desktop afterwards.

### Any other MCP client

- Transport: **Streamable HTTP**, URL `https://pocket.example.com/api/mcp`.
- Header: `Authorization: Bearer ppa_…`.
- The server is stateless and answers JSON (no SSE stream, no session id); `GET` and
  `DELETE` on the endpoint answer `405`. Each POST is checked on its own, so a revoked token
  stops working on its next call.

### Plain HTTP (curl)

```sh
export PP=https://pocket.example.com
export AUTH="Authorization: Bearer $POCKETPVE_TOKEN"

# Who am I, and which hosts can I use?
curl -s -H "$AUTH" $PP/api/agent/me

# Guests on the first host (X-PocketPVE-Host picks another one)
curl -s -H "$AUTH" "$PP/api/pve/cluster/resources?type=vm"

# Start CT 112 on node pve (no CSRF header is needed with a Bearer token)
curl -s -H "$AUTH" -X POST $PP/api/pve/nodes/pve/lxc/112/status/start
# -> "UPID:pve:…"  (the task id), or, when it needs approval:
# -> 202 {"approvalId":"Xy…","status":"pending","expiresAt":…,"message":"Waiting for the owner…"}

# Wait (up to 60 s per call) for the owner's decision
curl -s -H "$AUTH" "$PP/api/agent/approvals/Xy…?wait=60"
# -> {"status":"executed","result":{"status":200,"upid":"UPID:pve:…"}, …}
```

Request bodies are JSON (`-H 'content-type: application/json' -d '{"snapname":"pre-upgrade"}'`).

### Example: a homelab bot (Telegram, "hermes")

A bot that answers "reboot jellyfin" in a Telegram chat, without ever holding a Proxmox
credential:

```python
import os, time, requests

PP = "https://pocket.example.com"
H = {"Authorization": f"Bearer {os.environ['POCKETPVE_TOKEN']}"}

def guest(name):
    rows = requests.get(f"{PP}/api/pve/cluster/resources?type=vm", headers=H).json()
    return next(r for r in rows if r.get("name") == name)

def reboot(name, say):
    g = guest(name)
    r = requests.post(f"{PP}/api/pve/nodes/{g['node']}/{g['type']}/{g['vmid']}/status/reboot", headers=H)
    if r.status_code == 202:
        approval = r.json()["approvalId"]
        say(f"Asked the owner to approve rebooting {name}…")
        while True:
            res = requests.get(f"{PP}/api/agent/approvals/{approval}?wait=60", headers=H)
            if not res.ok:  # the server restarted, or the token was revoked
                return say(f"Not rebooted: {res.json()['message']}")
            a = res.json()
            if a["status"] not in ("pending", "approved"):
                break
        if a["status"] != "executed":
            return say(f"Not rebooted: {a['status']}")
        upid = a["result"]["upid"]
    elif r.ok:
        upid = r.json()
    else:
        return say(f"Refused: {r.json()['message']}")
    say(f"Rebooting {name} (task {upid})")
```

Your phone gets "Agent 'hermes' wants to reboot CT 112 jellyfin on proxmox"; you approve or
deny it in the app. The bot never retries a refused or denied action on its own.

## Scopes

| Scope | May |
|---|---|
| `read` | Status, metrics (RRD), tasks and task logs, syslog, guest configs and snapshots, storage contents, alerts, the overview and storage forecasts. Only an allowlist of read paths ([`READ_PATHS`](../server/src/agents/policy.ts)); anything else needs `admin`. |
| `operate` | `read`, plus start (with no parameter but `timeout`: any other makes it a change of the guest, for `admin`), shut down, reboot and resume a guest, create a snapshot, back up now (named guests, in snapshot mode, never removing or pruning old backups: `mode=snapshot` and `remove=0` have to be sent, because Proxmox prunes by the storage's retention when `remove` is left out; `protected=1` always waits for approval), acknowledge and snooze alerts. |
| `admin` | Also hard stop, suspend and reset a guest (a shutdown with `forceStop`, or a shutdown or reboot with a `timeout` under 60 seconds, can end in a kill and counts as a stop or reset), and everything the app can do through the API, still under every server guard (`READ_ONLY`, `PROTECTED_VMIDS`, the management-interface guard, no `access/*` writes) and never the things under [No shell](#ai-agents-and-bots). |

An action PocketPVE does not know is treated as `admin`, and needs approval.

## Limits per token

- **Expiry** (optional). An expired token is refused like a revoked one. A write checks the
  token again once its body has arrived, so revoking, expiry or narrowing also stops a
  request that is still being sent.
- **Hosts**: every host, or a list. Routes that span every host (`/api/overview`,
  `/api/activity`) are refused to a token limited to some hosts; `GET /api/alerts` lists
  only its hosts' alerts, and its counts, `checkedAt` and `pveReachable` cover those only.
- **Guests**: every guest, or a list of VMIDs and/or Proxmox tags (a guest with any listed
  tag is in). Guest paths of other guests are refused, guest listings
  (`cluster/resources`, `nodes/<node>/qemu|lxc`, task lists, storage contents, pool members,
  HA resources and rules, guests without a backup, network counters) leave them out, reads outside the read list are
  refused even to an `admin` token (the configuration inside a backup, for one), and a write that cannot be shown to touch only allowed guests (migrating one that an HA rule keeps together with another, a node-wide action,
  `vzdump --all`, a `vzdump` with `stop`, `dumpdir` or `tmpdir`, a pool, waking a host) is refused. So is a read whose query names another
  guest (`cluster/nextid?vmid=…`, `cluster/ha/rules?resource=vm:…`) or a `resource` that names no guest. `/api/overview` is refused to it; `GET /api/alerts`
  leaves out alerts about other guests (stopped, without a backup, a failed task) and task
  alerts whose guest cannot be told, and it cannot acknowledge, snooze or dismiss
  alerts (which guest an alert action is about is not known before it runs). What the node
  says as a whole is not filtered and can name other guests: syslog, the cluster log, the log
  of a backup job, backup job settings, HA groups and the comment of an HA rule that keeps all its guests. The temporary copy a backup test
  makes is outside every such limit, whatever its id and tags, while PocketPVE keeps track of it
  (not once you dismiss a left-over copy).
- **Rate limit**: requests a minute (default 60; an MCP call counts once, whatever the
  tool does inside). Over it: `429` with `Retry-After`.

## Approvals

Each token has a policy of which kinds of action wait for the owner. The defaults:

| Waits for approval | Runs at once |
|---|---|
| stop, shutdown, reboot, delete (guest, snapshot, volume), restore, snapshot rollback, network changes and apply (node or guest interfaces; a guest interface change waits when either network or config changes do), firewall changes, moving a disk and deleting one (an unused disk, or any with `force`; these wait when either delete or config changes do), HA changes (also when stop does), changing a node's disks and any other delete (both also when delete does), removing old backups, a backup that may stop its guest, remove old ones or reach past the named guests (anything but `mode=snapshot` with `remove=0` and harmless options; waits when any of backup, delete or stop does; with `stop`, which aborts the node's running backups, also when config changes do), a protected backup (`protected=1`, for every token whatever its policy, since retention never removes it), host power (reboot/shutdown, stop all, migrate all, bulk actions, Wake-on-LAN), a container migration with restart (also when stop does), a migration to another cluster (`remote_migrate`; waits when any of config, stop or delete does), creating or editing a backup job (also when stop does, unless the request says `mode=snapshot`, and also when delete does, unless it says `remove=0`; the stored job is not read, and naming `mode` or `remove` in `delete=` does not count), setting backup retention (`prune-backups`, `maxfiles`) and deleting a backup job (also when delete does), any other change | start, snapshot create, back up now (snapshot mode, old backups kept), alert acknowledge/snooze, every read |

You can change it per token in Settings > Agents. Then:

1. The agent's call passes every check first (scope, limits, the Proxmox guards). A request
   that would be refused anyway is refused, not queued. So is one too long to be shown in
   full (`413`): more than 200 parameters, over 32,000 characters of them together, or a path over 2,000.
2. It is answered `202 { approvalId, status: "pending", expiresAt, message }`, and your
   devices get a push: "Agent 'hermes' wants to reboot CT 112 jellyfin on proxmox". The
   Approvals screen (a badge on Home, and Settings > Agents) shows it with every parameter it
   sends, in full (of a password or token only that it is set; in a `target-endpoint` the other
   cluster's API token reads `(hidden)`, the host stays readable), and its method and path. A
   value over 2,000 characters starts shortened, and Approve waits until you have shown all of
   it. The oldest
   request is on top, so a new one does not move the buttons under your thumb. When a card leaves
   or changes and the others move, Approve ignores presses for a moment.
3. **Approve** runs the stored request, exactly as it was sent (method, path, query, body,
   host), once, as the token that asked, through every guard again, and records the task
   UPID. **Deny** drops it. Nobody deciding within the token's timeout (15 minutes by
   default) expires it. Revoking the token cancels its pending requests.
4. The agent polls `GET /api/agent/approvals/:id` (`?wait=N` long-polls up to 60 s) and gets
   `pending`, `approved` (running), `executed` (with `result.upid`), `failed` (with
   `result.message`), `denied`, `expired` or `cancelled`. It cannot make a request run, and
   cannot see another token's requests.

Pending requests live in memory: a server restart drops them (they never run). A token may
have at most 10 pending at once.

## What a token can reach

Default deny: a route is open to tokens only when listed here (`ROUTES` in
`server/src/agents/service.ts`).

| Route | Scope |
|---|---|
| `GET /api/agent/me`, `GET /api/agent/approvals`, `GET /api/agent/approvals/:id` | any |
| `POST /api/mcp` | any (each tool checks its own) |
| `GET /api/pve/*` | read paths: any; others: admin |
| `POST/PUT/DELETE /api/pve/*` | by action (see [Scopes](#scopes)) |
| `GET /api/alerts`, `/api/forecast/storage`, `/api/host/sensors`, `/api/host/reboot-required`, `/api/hosts/:id/status` | read |
| `POST /api/alerts/ack`, `unack`, `snooze`, `unsnooze` | operate |
| `POST /api/alerts/dismiss`, `POST /api/hosts/:id/wake`, `GET /api/activity` | admin |
| `GET /api/overview` | read (tokens for every host only) |

Never: `/api/auth/*`, `/api/lock/*`, `/api/security/*` (passkeys, TOTP, OIDC), the app lock,
`/api/agents` and `/api/approvals` (tokens cannot make, change or approve tokens or
requests), alert settings, push subscriptions and test pushes, `/api/console/*` and the
console websockets, the lm-sensors install.

## MCP tools

| Tool | Scope | Does |
|---|---|---|
| `list_hosts` | read | Hosts the token may use, with their nodes |
| `list_guests` | read | VMs and containers; filters `status`, `type`, `tag`, `search` |
| `guest_status` | read | One guest's state, uptime, CPU, memory, disk, network, HA |
| `guest_metrics` | read | Average and peak CPU, memory, network, disk IO over an hour, day or week |
| `list_tasks` | read | Recent tasks; for one guest or failed ones (`vmid`, `failedOnly`) each node's older tasks too, naming nodes that could not be read |
| `task_log` | read | A task's status and the last lines of its log: how many lines were left out, and up to 50 of those that start with `ERROR` or `WARN`, with their line numbers (errors first; `moreEarlierProblems` when there are more) |
| `list_alerts` | read | Open, acknowledged and snoozed alerts |
| `ack_alert`, `snooze_alert` | operate | Acknowledge or snooze an alert |
| `start_guest`, `shutdown_guest`, `reboot_guest` | operate | Power actions (UPID or "waiting for approval") |
| `stop_guest` | admin | Hard stop |
| `create_snapshot`, `list_snapshots` | operate / read | Snapshots |
| `rollback_snapshot` | admin | Roll back to a snapshot |
| `backup_guest`, `list_backups` | operate / read | Back up now (snapshot mode, keeps old backups); list archives (the newest 200), naming storages and nodes that could not be read |
| `storage_status` | read | Storages with used/total and the fill forecast |
| `node_status` | read | A node's CPU, memory, root disk, load, uptime, versions |
| `approval_status` | read | A held request's state (`wait` up to 50 s: many MCP clients give up on a call after 60) |

Every tool is a REST call made inside the server as the same token, so it gets exactly the
REST answer: a refusal is a tool error with the server's message, and a held action returns
"Waiting for owner approval (id …). … Call approval_status …" with
`structuredContent: { approvalId, status: "pending" }`.

## Security model

- **Least privilege.** Make one token per agent, with the smallest scope that works, an
  expiry, and host and guest limits where you can. A read token cannot change anything.
- **A human in control.** Risky actions wait for you on your phone, and run only as they
  were asked for, once.
- **What an agent reads can be hostile.** Guest names, tags, notes, snapshot descriptions, alerts
  and task logs are text that whoever runs a guest can write, and may hold instructions meant for
  the agent. The MCP server tells the agent to treat them as data, which a model may still ignore:
  the token's scope, limits and approvals are what holds.
- **Audit.** Everything an agent changes is in the activity log (Settings > Activity log),
  with the token's name ("Rebooted CT 112 jellyfin on proxmox (agent “hermes”)"), as are
  approval requests, approvals, denials, expiries, and tokens made, changed and revoked.
  Request bodies are never logged.
- **Making a token needs you, freshly.** Creating a token, or giving one more (a wider scope,
  more hosts or guests, a higher rate limit, a later or no expiry, an action that no longer
  waits for approval), needs a passkey or the password verified in the last 5 minutes, like
  turning the app lock off; otherwise `403 { message: "Verify it is you first", need: "verify" }`.
  A token outlives the session, so a stolen unlocked phone must not be able to mint one
  quietly. Narrowing, renaming, revoking and deleting need no check. You are also notified
  (push and every channel) when a token is created ("New agent token 'x' (operate) created
  from Android Chrome"), its scope is raised, or it is revoked.
- **A token made by an OIDC user follows that user.** Once the access rules no longer allow
  them (after a restart), the token is refused and shown as blocked.
- **Tokens outlive a password change.** Changing `APP_PASSWORD` or `SESSION_SECRET` ends
  every session but not agent tokens: revoke them too if you think the app was misused.
- **Revoking.** Settings > Agents > Revoke ends a token on its next request and cancels its
  pending approvals. Delete removes it from the list. A lost or leaked token: revoke it.
- **Storage.** `DATA_DIR/agents.json` (mode 600, written atomically) holds each token's
  settings and an HMAC-SHA256 of the token with a random server pepper kept in the same file;
  the token itself is never stored or logged. A damaged file stops the server, also when only
  a token's limits, expiry or revocation cannot be read (so none of them is ever forgotten);
  delete it to remove every token.
- **No CSRF exposure.** A request with `Authorization: Bearer` is authenticated by the token
  alone, never by a cookie that came along, so it needs no `X-Requested-With`; a browser
  cannot attach that header to a cross-site request.
- **Transport.** Serve PocketPVE over HTTPS (or a tailnet) when an agent reaches it over a
  network: the token is a password.
