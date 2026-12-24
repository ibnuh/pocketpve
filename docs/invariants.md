# Implicit invariants

This file lists what the code relies on without stating or enforcing it, and checks each claim.
Each row has exactly one status:

- **PROVED**: the claim is checked by exhaustive enumeration of a finite domain in a test. Where
  that domain is a bound (the approvals model check), the bound is stated in the row.
- **PROPERTY-TESTED**: a [fast-check](https://fast-check.dev) property, run at `FC_RUNS=1000` or
  more during the audit. The committed tests default to 100 runs (fewer for the file-system and
  ring tests) so the suite stays fast.
- **COUNTEREXAMPLE**: the claim is false. The row gives the minimal (shrunk) input. A committed
  test marked `it.fails` holds that input, so the gate stays green until someone fixes it.
- **FIXED**: was a counterexample; the code is fixed and the test that held the input is now a
  plain passing test (the row keeps its original shrunk input in the notes).

Tests live beside the code as `*.invariant.test.ts`. Useful knobs:

```sh
FC_RUNS=2000 pnpm vitest run $(git ls-files '*.invariant.test.ts')   # exploration strength
MODEL_N=3 pnpm vitest run server/src/agents/approvals.invariant.test.ts  # model check, 3 requests
```

The audit ran every file at `FC_RUNS=1000` (and `MODEL_N=3`), and most files again at `FC_RUNS=2000`.

## Summary

| Status | Rows |
| --- | --- |
| PROVED | 9 (7 bounded model-check rows, 2 finite enumerations) |
| PROPERTY-TESTED | 73 |
| FIXED | 17 (A1, A3, C4, E2b, E5b, E7b, F3b, H4, S5, S6c, S7c, T4, T4b, U1b, V1b, W2c, A7b) |
| COUNTEREXAMPLE | 0 |

### Fixed

| Id | Severity | Reachable from | Was | Fix |
| --- | --- | --- | --- | --- |
| A1 | **medium** | agent (token) input | A guest-limited token can change a guest outside its limit through disk keys and `target-vmid` (confirmed end to end) | guestTargets reads every guest a write names through paramGuests in pvepath.ts (target-vmid, newid, every disk-key field, a qemu `archive` or lxc `ostemplate` restore); guardDecision reads the same disk fields through diskVolumeOwners, and a differential property over guest paths keeps the two in agreement; end-to-end tests cover move_disk and attaching another guest's disk |
| H4 | low-medium | system clock stepping back | One future bucket makes chart reads build ~525 000 rows | query never returns rows after now, and `since` is never after now. Future buckets stay in the ring until they age out: deleting them would lose real history when the clock starts behind |
| A3 | low | real PVE names | A node, storage or snapshot named `monitor`, `agent`, … is unreachable for every token | `pveForbidden` allows keywords in resource-name positions (node, vmid, storage, snapshot, volume, task, network, service, pool, backup job, HA resource) while still refusing console/shell/agent endpoints in every other position |
| S7c | low | many source addresses (e.g. one IPv6 /48) | Login failures counted while the limiter table was full are forgotten once it drains | a client whose own failures all came after the overflow bucket's oldest is held to both counts together |
| C4 | low | normal use | A read cache answer can be older than one already served for the same key | a `maxAge 0` read replaces an existing cached entry for the key (without storing a new entry if none existed) |
| S6c | low | trusted proxy only | `::ffff:0:0:0:0:0:0` and `0:ffff::` get different rate-limit keys | only a dotted-quad `::ffff:` tail is stripped as IPv4; all IPv6 spellings canonicalize consistently |
| E5b | low | real PVE data | After a critical alert, 88 % full shows "critical" but 92.9 % shows "warning" | a critical alert held in the band below warning drops to warning |
| W2c | low | user (window size) | Terminal resizes above 1000 columns or rows are dropped silently; a first resize that large keeps the shell from starting | the server clamps resizes to 1000 instead of dropping them |
| S5 | low | anyone holding a cookie | Session cookies are malleable: extra characters still verify (not a forgery) | only the signature spelling the server issued verifies (session cookie and OIDC transaction cookie) |
| T4 | low | hand-edited `agents.json` | Duplicate token ids: `revoke(id)` leaves the second one live | loading keeps the first token of a repeated id and drops the rest |
| T4b | low | hand-edited `agents.json` | Loaded rate limits are not bounded to 1..600 | loaded rate limits are clamped to 1..600 |
| A7b | info | not reachable today | `actionPolicy("__proto__")` returns a prototype member (still fails closed) | ACTIONS is looked up with Object.hasOwn |
| E2b | info | not reachable in practice | Two checks with the same timestamp can repeat an alert id | colliding alert ids receive a deterministic `.1`, `.2`, … suffix |
| F3b | info | not reachable from PVE | Two samples sharing the newest time make the forecast depend on input order | samples are sorted deterministically by time, then used, then total |
| E7b | cosmetic | real data | `formatSize(1048575)` prints "1024 KiB" | formatSize bumps the unit as formatBytes does |
| V1b | cosmetic | real data | `formatBytes(102359)` prints "100.0 KiB" (four significant digits) | decimal precision is re-evaluated after rounding so 3 significant digits holds across the 100 boundary |
| U1b | cosmetic | real data, rare | Projection x values repeat when the storage is seconds from full | projection timestamps are deduplicated to strictly increasing integer seconds ending at the full value |

## Table

Locations are `path:line` at commit 3a18f84.

### Proxmox passthrough (path, body, guard)

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| P1 | An accepted PVE path has no empty, `.`, `..`, slash, backslash or control segment | server/src/pvepath.ts:16 | PROPERTY-TESTED | server/src/pvepath.invariant.test.ts | Generator mixes traversal pieces (`%2e`, `%2f`, `%5c`, `%252e`, `%00`) with free strings |
| P2 | `parsePvePath(encodePvePath(s))` is the identity on accepted segments | server/src/pvepath.ts:34 | PROPERTY-TESTED | same | |
| P3 | The upstream URL `base + encodePvePath(s)` keeps the origin and the `/api2/json/` prefix, has one path segment per segment and no query or fragment | server/src/pve.ts:133 | PROPERTY-TESTED | same | Checked with WHATWG `URL`, the parser undici uses |
| P4 | `mergeParams(toForm(body), "")` gives back every non-null field as PVE reads it (booleans as 1/0) | server/src/pvepath.ts:37 | PROPERTY-TESTED | same | Keys are restricted to `[a-z][a-z0-9_-]*` |
| P5 | A name sent in both the body and the query string is refused | server/src/pvepath.ts:59 | PROPERTY-TESTED | same | |
| P6 | `guardDecision` never refuses a GET, and in read-only mode refuses every other method | server/src/pvepath.ts:168 | PROPERTY-TESTED | same | Over the guarded route families |
| P7 | Adding guests to PROTECTED_VMIDS never turns a refusal into an allow (monotone) | server/src/pvepath.ts:166 | PROPERTY-TESTED | same | |
| P7b | The decision does not depend on the letter case of route words | server/src/pvepath.ts:171 | PROPERTY-TESTED | same | Volume ids are left alone: PVE treats them as case-sensitive |
| P8 | `volumeOwners` names guest N for every canonical volume id of N (disk, directory layout, vzdump, PBS) | server/src/pvepath.ts:126 | PROPERTY-TESTED | same | |
| P9 | The server accepts a volume path exactly when the browser's `volumePathBlock` says it can send it, and sees the same volume id | web/src/lib/storage-queries.ts:118 | PROPERTY-TESTED | same | Browser module loaded at run time. Node and storage names are restricted to PVE's alphabet; empty volid parts are dropped on both sides |
| P10 | `pvePath` of PVE-shaped segments (names, ids, UPIDs) round trips through `parsePvePath` | web/src/lib/api.ts:138 | PROPERTY-TESTED | same | |
| P11 | PVE's own query parser reads what `canonicalQuery` sends on exactly as `mergeParams` (and so every guard) read what came in | server/src/pvepath.ts | PROPERTY-TESTED | server/src/pvepath.invariant.test.ts | PVE drops whatever follows a second `=`; its parser is modelled in the test |

### Agent tokens: policy, settings, storage

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| A1 | `guestTargets` covers every guest that `guardDecision` treats as touched, so a token's guest limit agrees with PROTECTED_VMIDS | server/src/agents/policy.ts:214 | **FIXED** | server/src/agents/policy.invariant.test.ts (unit and end-to-end tests, formerly `it.fails`) | Shrunk: `POST nodes/pve/qemu/101/move_disk {target-vmid:102}`; `PUT nodes/pve/qemu/101/config {scsi1:"local-lvm:vm-102-disk-0"}`; `POST nodes/pve/qemu {vmid:101, rootfs:"local-lvm:vm-102-disk-0"}`. For each, `guestTargets` returns `[101]`. **Medium.** A token limited to guest 101 can move a disk into guest 102, or attach or take over 102's disk (read and write its data). These actions are `admin` scope (`guest.move-disk`, `guest.config` and `guest.create` are unlisted, so they map to admin "config"), and they wait for approval under the default policy (`config: true`). An owner who turns approval off for "config" on a guest-limited admin token loses the limit. Confirmed end to end: through `createApp`, with such a token, the mock Proxmox client receives `POST nodes/pve/qemu/101/move_disk [target-vmid=102]`, while the same token is refused on guest 102 directly. This is PocketPVE's own check only; whether Proxmox refuses depends on the privileges of the PVE API token, which was not tested. Fixed: guestTargets reads every guest a write names through paramGuests in pvepath.ts (target-vmid, newid, every disk-key field, a qemu `archive` or lxc `ostemplate` restore); guardDecision reads the same disk fields through diskVolumeOwners, and a differential property over guest paths keeps the two in agreement; end-to-end tests cover move_disk and attaching another guest's disk. |
| A1′ | Same as A1 on routes outside `nodes/<n>/(qemu\|lxc)/<id>`, with disk keys excluded | server/src/agents/policy.ts:229 | PROPERTY-TESTED | same | Precondition: no disk keys (`scsiN`, `rootfs`, …). That case is A1 |
| A2 | Every console, shell or guest-agent endpoint is forbidden to tokens, in any letter case | server/src/agents/policy.ts:134 | PROPERTY-TESTED | same | |
| A3 | `pveForbidden` refuses only console and shell endpoints, not resources whose user-chosen name is one of the keywords | server/src/agents/policy.ts:137 | **FIXED** | same | Shrunk: `nodes/monitor/status`. **Low**, fails closed: a node, storage, snapshot or volume named `monitor`, `agent`, `execute`, … is unreachable to every token. Fixed: keywords are allowed in known resource-name positions while still refused in every other position |
| A4 | `filterListing` returns an ordered sub-list of its input and is idempotent | server/src/agents/policy.ts:261 | PROPERTY-TESTED | same | |
| A4b | No row of a guest outside the limit survives a guest listing | server/src/agents/policy.ts:261 | PROPERTY-TESTED | same | |
| A5 | When `widens(prev, next)` is empty, `next` grants nothing that `prev` did not (scope, hosts, guests, approval, expiry, rate) | server/src/agents/tokens.ts:225 | PROPERTY-TESTED | same | Checked semantically, against a permission predicate built from `scopeAllows`, `rowAllowed` and `needsApproval` |
| A6 | Scopes form a total, reflexive, transitive order | server/src/agents/policy.ts:15 | PROVED | same | Exhaustive over the 3×3×3 scope triples |
| A7 | Every `<object>.<verb>` action gets a known scope and approval key; unknown ones need admin and approval | server/src/agents/policy.ts:101 | PROPERTY-TESTED | same | Domain: the dotted names `describePve` and the alert routes build |
| A7b | `actionPolicy` gives a known scope for any string | server/src/agents/policy.ts:101 | **FIXED** | same | Shrunk: `"__proto__"` (also `"toString"`). `ACTIONS` is a plain object literal. **Info**: no caller builds such a name, and the result fails closed (`scopeAllows(x, undefined)` is false) Fixed: ACTIONS is looked up with Object.hasOwn. |
| A8 | Guest status, config, rrddata and snapshot paths are on the read list in any letter case | server/src/agents/policy.ts:165 | PROPERTY-TESTED | same | |
| T1 | `normalizeAgentsData` of a JSON round trip of valid data is the identity, and is idempotent | server/src/agents/tokens.ts:112 | PROPERTY-TESTED | server/src/agents/tokens.invariant.test.ts | |
| T2 | `save()` then `open()` gives the same data; concurrent saves leave no temp file | server/src/agents/tokens.ts:285, server/src/alerts/store.ts:78 | PROPERTY-TESTED | same | Real temp directory; 30 runs committed, 1000 in the audit |
| T3 | A created token verifies, and after `revoke` it never verifies and is never live | server/src/agents/tokens.ts:350 | PROPERTY-TESTED | same | |
| T4 | After `revoke(id)`, no token with that id is live | server/src/agents/tokens.ts:332 | **FIXED** | same | Shrunk: two tokens with id `"dup"`. `get()` finds the first, so the second stays active. **Low**, reachable only by hand-editing `agents.json`: the loader does not check ids for uniqueness Fixed: loading keeps the first token of a repeated id and drops the rest. |
| T4b | A loaded token's rate limit is within `parseSettings`' 1..600 | server/src/agents/tokens.ts:101 | **FIXED** | same | Shrunk: `ratePerMin: 1e9`. **Low**, hand-edited file only Fixed: loaded rate limits are clamped to 1..600. |
| T5 | Accepted settings are in bounds, parsing them again changes nothing, and an empty update keeps everything | server/src/agents/tokens.ts:151 | PROPERTY-TESTED | same | |
| T6 | Any body is either refused or yields in-bounds settings; parsing never throws | server/src/agents/tokens.ts:151 | PROPERTY-TESTED | same | `fc.anything()` |

### Approvals state machine (exhaustive model check)

`server/src/agents/approvals.invariant.test.ts` runs a breadth-first search to closure over every
reachable abstract state of the real `Approvals` class. The alphabet is create, claim, deny,
consume (matching and mismatching request), finish (2xx and error), cancelToken, a 30 s clock
step and sweep. Each state is reached by replaying its sequence on a fresh instance. The
abstraction (per request: status, consumed, steps until expiry capped at 2) is exact within the
bound. The class branches on those, and otherwise only on the per-token pending cap (10, see M6)
and the KEEP_DONE trim (200), neither of which N ≤ 3 can reach. **Bound: N requests from 2
tokens** (slots alternate between them), with a 1-minute timeout. N = 3 (2 125 states, 53 125
transitions) ran in the audit. The committed run uses N = 2 (167 states, 3 006 transitions) to
stay fast. As a sanity check, removing the `consumed` check from `consume()`
makes M2/M4 fail.

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| M1 | Status changes only along pending→{approved, denied, expired, cancelled} and approved→{executed, failed}; terminal states never change | server/src/agents/approvals.ts:72 | PROVED (bounded, N ≤ 3) | approvals.invariant.test.ts | |
| M2 | A consumed request stays consumed and is approved, executed or failed | server/src/agents/approvals.ts:156 | PROVED (bounded, N ≤ 3) | same | |
| M3 | Every status change is announced to the listeners exactly once (activity log, push) | server/src/agents/approvals.ts:87 | PROVED (bounded, N ≤ 3) | same | |
| M4 | `consume` returns true at most once per request, only for the stored request, and only when approved (no double run) | server/src/agents/approvals.ts:156 | PROVED (bounded, N ≤ 3) | same | |
| M5 | Every decided request has a decision time | server/src/agents/approvals.ts:142 | PROVED (bounded, N ≤ 3) | same | |
| M5b | Expiry happens only through `sweep`, at `expiresAt <= now` | server/src/agents/approvals.ts:194 | PROVED (bounded, N ≤ 3) | same | Also: after a sweep, nothing overdue is still pending |
| M7 | `cancelToken(t)` cancels every pending request of t and changes no other token's requests | server/src/agents/approvals.ts:184 | PROVED (bounded, N ≤ 3) | same | |
| M6 | A token never has more than MAX_PENDING_PER_TOKEN pending requests | server/src/agents/approvals.ts:111 | PROPERTY-TESTED | same | Random sequences of up to 60 operations |

### Sessions and rate limits

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| S1 | `verifySession(signClaims(c))` gives back the claims (after the documented capping) and the times | server/src/session.ts:58 | PROPERTY-TESTED | server/src/session.invariant.test.ts | |
| S2 | Re-signing a verified session (`claimsOf`) is a fixed point (cookie renewal changes nothing) | server/src/session.ts:38 | PROPERTY-TESTED | same | |
| S3 | A cookie is refused at or after its expiry, and under another secret | server/src/session.ts:77 | PROPERTY-TESTED | same | |
| S4 | Changing any one character of the payload is refused | server/src/session.ts:77 | PROPERTY-TESTED | same | |
| S5 | Exactly one spelling of a signed cookie verifies | server/src/session.ts:82 | **FIXED** | same | Shrunk: append `"!"`. `Buffer.from(x, "base64url")` skips characters outside the alphabet and ignores the spare low bits. **Low**: malleable, not forgeable. The payload stays authenticated (S4) Fixed: only the signature spelling the server issued verifies (session cookie and OIDC transaction cookie). |
| S6 | Every spelling of one IPv6 address (padding, case, `::`) gets the same /64 key | server/src/session.ts:136 | PROPERTY-TESTED | same | Precondition: the address is not in 0:ffff::/32 (see S6c) |
| S6b | An IPv4-mapped address is keyed like its IPv4 address | server/src/session.ts:137 | PROPERTY-TESTED | same | |
| S6c | `::ffff:0:0:0:0:0:0` and `0:ffff::` (one address) share a key | server/src/session.ts:137 | **FIXED** | same | Found by S6. Fixed: only dotted-quad `::ffff:` tails are stripped as IPv4; all IPv6 spellings canonicalize consistently |
| S7 | Login limiter memory stays within maxKeys + 1 buckets; retryAfter is in [0, window] | server/src/session.ts:147 | PROPERTY-TESTED | same | Table of 4 keys, 10 clients: the overflow bucket is used heavily |
| S7b | While the table has room, a client is blocked exactly when it has `max` failures in the window | server/src/session.ts:147 | PROPERTY-TESTED | same | Precondition: fewer clients than keys (see S7c) |
| S7c | Failures counted while the table was full still block the client afterwards (the class comment: a flood cannot "earn anyone extra tries") | server/src/session.ts:163 | **FIXED** | same | Shrunk: maxKeys 4. Fixed: a client whose own failures all came after the overflow bucket's oldest is held to both counts together |

### Caches

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| C1 | A cached answer was stored at most `min(maxAge, ttl)` before the read | server/src/readcache.ts:50 | PROPERTY-TESTED | server/src/readcache.invariant.test.ts | |
| C2 | The cache holds at most `maxEntries`; `maxAge` 0 is never answered from the cache; answers are for the key asked | server/src/readcache.ts:40 | PROPERTY-TESTED | same | Model with fetches resolved and rejected by hand, in any order |
| C3 | Nothing fetched before `invalidate()` reaches a read started after it (no pre-write read after a write) | server/src/readcache.ts:75 | PROPERTY-TESTED | same | |
| C4 | No read returns an answer older than one already returned for the same key | server/src/readcache.ts:63 | **FIXED** | same | Shrunk: `get(k,1000)`→0 (stored), `get(k,0)`→1 (not stored), `get(k,1000)`→0. Fixed: a `maxAge 0` read replaces an existing cached entry for the key without creating a new entry |

### Storage forecast and charts

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| F1 | Every number in a forecast is finite (no NaN or Infinity), and spanDays ≥ 0 | server/src/forecast.ts:170 | PROPERTY-TESTED | server/src/forecast.invariant.test.ts | Realistic generator: epoch 2020–2030, step 30 min to 12 h, size 1 GiB to 1 PiB, trend plus noise plus cleanups, nulls, string fields, garbage. Mix: ~18 % growing, ~21 % steady, ~61 % unknown |
| F2 | "growing" means rate > 0 and at ≤ full90At ≤ full100At, 0 ≤ daysTo90 ≤ daysTo100 ≤ MAX_DAYS | server/src/forecast.ts:214 | PROPERTY-TESTED | same | |
| F3 | The forecast does not depend on sample order (unique times) | server/src/forecast.ts:178 | PROPERTY-TESTED | same | |
| F3b | …nor when two samples share the newest time | server/src/forecast.ts:179 | **FIXED** | same | Shrunk: `[{t,used:1},{t,used:2}]` versus the reverse order. Fixed: samples are sorted deterministically by time, then used, then total |
| F4 | A strictly linear fill is "growing" at the true rate (within 1 %) | server/src/forecast.ts:170 | PROPERTY-TESTED | same | |
| U1 | The usage projection starts at the anchor, never decreases, stays ≤ the size, and its x never goes back | web/src/lib/forecast.ts:118 | PROPERTY-TESTED | web/src/lib/forecast.invariant.test.ts | |
| U1b | Projection x values are strictly increasing | web/src/lib/forecast.ts:133 | **FIXED** | same | Shrunk: 1 byte left at 1 B/s. Fixed: projection timestamps are deduplicated to strictly increasing integer seconds ending at the full value |
| U2 | `usageChart`: one value per x in every series, x ascending, history unchanged before the projection | web/src/lib/forecast.ts:152 | PROPERTY-TESTED | same | |
| U3 | `forecastLevel` is monotone: a sooner full date is never less urgent | web/src/lib/forecast.ts:85 | PROPERTY-TESTED | same | |
| V4 | `binaryTicks`: step is a power of two, max is a multiple of step that covers the data, 1 ≤ ticks ≤ maxTicks | web/src/lib/format.ts:183 | PROPERTY-TESTED | web/src/lib/format.invariant.test.ts | Includes exact powers of two, NaN and negative input |

### Time bucketing (temperature history)

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| H1 | Chart rows are step-aligned and one step apart, at most span/step + 2 of them, finite, with peak ≥ average | server/src/temp-history.ts:187 | PROPERTY-TESTED | server/src/temp-history.invariant.test.ts | Histories built by `addSample` with the clock moving forward |
| H2 | Each ring stays within its `keep` | server/src/temp-history.ts:146 | PROPERTY-TESTED | same | |
| H3 | A saved history loads back with the same chart answers (JSON round trip through `normalizeHost`) | server/src/temp-history.ts:231 | PROPERTY-TESTED | same | Compared as the JSON the API sends: `-0` comes back as `0` |
| H4 | `query()` returns at most span/step + 2 rows, even after the clock steps back | server/src/temp-history.ts:207 | **FIXED** | same | Shrunk: one sample a year ahead, then one at now. The "hour" chart builds 525 601 rows instead of ≤ 62. **Low-medium**: CPU and memory on every chart read until the future bucket leaves the ring (about a day for minute rows, a week for half-hour rows). Reachable from a clock step (dead RTC fixed by NTP, VM snapshot restore), not from user input. Nothing guards it: the service samples at `Date.now()` and `normalizeHost` keeps future rows from the file Fixed: query never returns rows after now, and `since` is never after now. Future buckets stay in the ring until they age out: deleting them would lose real history when the clock starts behind. |
| H5 | `summarize` gives unique series keys and labels, at most 16, values in (−40, 200), limits in (0, 200) | server/src/temp-history.ts:76 | PROPERTY-TESTED | same | |

### Alert rules

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| E1 | At most one open alert per key | server/src/alerts/engine.ts:223 | PROPERTY-TESTED | server/src/alerts/engine.invariant.test.ts | Random checks (storage around thresholds, inactive storage, temperatures, PVE down) mixed with user actions |
| E2 | Alert ids are unique while time moves forward | server/src/alerts/engine.ts:274 | PROPERTY-TESTED | same | Precondition: each check is at least 1 ms after the last (see E2b) |
| E2b | Alert ids are unique even when checks share a timestamp | server/src/alerts/engine.ts:274 | **FIXED** | same | Shrunk: 96 %, 0 %, 0 %, 96 % at one `now` repeats `storage:pve/local@…`. Fixed: colliding alert ids receive a deterministic `.1`, `.2`, … suffix |
| E3 | Acknowledged and snoozed are never set together | server/src/alerts/engine.ts:800 | PROPERTY-TESTED | same | |
| E4 | A resolved alert never reopens or changes its resolve time; anything needing attention is open | server/src/alerts/engine.ts:302 | PROPERTY-TESTED | same | |
| E5 | With no open critical storage alert, a fuller storage never gets a milder severity | server/src/alerts/engine.ts:452 | PROPERTY-TESTED | same | Precondition: no open critical alert for the storage (see E5b). Alerts that are clearing (clearStreak > 0) count as not raised |
| E5b | Severity is monotone in fill once a critical alert is open | server/src/alerts/engine.ts:467, :476 | **FIXED** | same | Shrunk: 96 %, then 88 % (stays **critical**, held in the band warn−2..warn) versus 92.9 % (downgraded to **warning**). **Low**. Reachable from real PVE data Fixed: a critical alert held in the band below warning drops to warning. |
| E6 | An open critical storage alert stays critical within the hysteresis band | server/src/alerts/engine.ts:467 | PROPERTY-TESTED | same | |
| E7 | `formatSize` never prints ≥ 1024 next to a unit below PiB | server/src/alerts/engine.ts:484 | PROPERTY-TESTED | same | Precondition: excludes values that round up to the next unit (that case is E7b) |
| E7b | …including values just under a unit boundary | server/src/alerts/engine.ts:484 | **FIXED** | same | Shrunk: 1048575 B prints "1024 KiB". **Cosmetic**. `formatBytes` has the unit bump; `formatSize` does not Fixed: formatSize bumps the unit as formatBytes does. |

### Credential boundary, framing, files

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| B1 | No response body or header carries the PVE token secret (raw, base64, URL-encoded, or as `PVEAPIToken=`) for any Proxmox answer or error | server/src/pve.ts:113 | PROPERTY-TESTED | server/src/boundary.invariant.test.ts | Full app, 20 routes (auth, overview, sensors, activity, security, agents, passthrough reads and writes, guarded and refused writes, traversal, 404, login), with and without a session cookie. Proxmox answers drawn from `fc.jsonValue` and `PveError`s with arbitrary messages. The Proxmox client is a mock, so the real client's error strings (`createPve`, server/src/pve.ts) are not covered |
| B2 | The changes header decodes to a UTF-8 prefix of `changes`, never splits a character, fits MAX_CHANGES_BYTES, is flagged iff cut, and keeps as much as fits | server/src/routes/pve.ts:29 | PROPERTY-TESTED | same | Grapheme, binary (lone surrogates) and ASCII strings |
| W1 | The server parser gives back exactly the bytes of an input frame | server/src/shell.ts:23 | PROPERTY-TESTED | server/src/shell.invariant.test.ts | |
| W1b | The browser encoder and the server parser agree: the frames of any text carry exactly its UTF-8 bytes | web/src/lib/term-socket.ts:28 | PROPERTY-TESTED | same | Includes lone surrogates and every chunk size from 4 to 2048 |
| W2 | Resize frames round trip for 1..1000 and are refused outside it | server/src/shell.ts:23 | PROPERTY-TESTED | same | |
| W2b | Every resize the browser sends for sizes ≤ 1000 is applied | web/src/lib/term-socket.ts:49 | PROPERTY-TESTED | same | |
| W2c | Every resize the browser sends is applied | server/src/shell.ts:15 | **FIXED** | same | Shrunk: `(2, 1001)`. The browser has no upper bound; the server ignores anything over MAX_DIM = 1000 without a reply (server/src/shell.ts:231). Because the first resize starts the session (:235), a first resize that large leaves the shell unstarted until a smaller one arrives; later ones leave the old size in place. **Low**. Reachable with a zoomed-out browser on a large screen Fixed: the server clamps resizes to 1000 instead of dropping them. |
| W3 | For any bytes, an input frame's data lies inside the frame and is at most the declared length | server/src/shell.ts:23 | PROPERTY-TESTED | same | A declared length longer than the data is accepted and the data cut short (lenient, not unsafe) |
| O1 | `base32Decode(base32Encode(b))` is the identity; decoding ignores case, spaces and padding | server/src/auth/totp.ts:16 | PROPERTY-TESTED | server/src/auth/totp.invariant.test.ts | |
| O2 | A TOTP code made at t verifies within ±1 step and returns a step in the window, at or before its own | server/src/auth/totp.ts:78 | PROPERTY-TESTED | same | |
| O3 | A TOTP step is never accepted twice (accepted step > lastCounter) | server/src/auth/totp.ts:78 | PROPERTY-TESTED | same | |
| O4 | Recovery codes normalize to 12 alphabet characters; normalizing is idempotent and ignores case, spaces and dashes | server/src/auth/totp.ts:110 | PROPERTY-TESTED | same | |
| N1 | `prefixOf` maps every contiguous IPv4 netmask to its prefix length | server/src/netguard.ts:43 | PROVED | server/src/netguard.invariant.test.ts | Exhaustive over all 33 masks |
| N2 | `canonicalIp` is idempotent and gives one form for every spelling of an IPv6 address (with or without /len) | server/src/netguard.ts:27 | PROPERTY-TESTED | same | |
| N3 | A CIDR and its bare IPv4 address canonicalize alike | server/src/netguard.ts:27 | PROPERTY-TESTED | same | |
| X1 | No request path serves a file outside the build directory (including a sibling `dist-secret.txt`) | server/src/static.ts:144 | PROPERTY-TESTED | same | Real files in a temp directory. The URL parser collapses `..` and `%2e%2e` before the handler. Pieces like `..%2f..` and `%5c` survive it and decode to `..` segments: 302 of 2 000 generated paths (15 %) reach the outside-root check |

### Web formatting

| Id | Invariant | Location | Status | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| V1 | `formatBytes` always prints "<number> <unit>", the number < 1024 unless PiB, and a dash for non-finite input | web/src/lib/format.ts:30 | PROPERTY-TESTED | web/src/lib/format.invariant.test.ts | Includes every k·1024−1 |
| V1b | `formatBytes` shows three significant digits, as its doc comment says | web/src/lib/format.ts:23 | **FIXED** | same | Shrunk: 102359 B prints "100.0 KiB". Fixed: decimal precision is re-evaluated after rounding so 3 significant digits holds across the 100 boundary |
| V2 | `formatBytes` is monotone: a larger size never reads smaller | web/src/lib/format.ts:30 | PROPERTY-TESTED | same | |
| V3 | `formatPercent` never prints NaN or a negative value | web/src/lib/format.ts:56 | PROPERTY-TESTED | same | |
| V5 | A counter rate is undefined, or finite and ≥ 0 | web/src/lib/format.ts:149 | PROPERTY-TESTED | same | Domain: times < 2^45 ms, values < 2^60 |
| V6 | `parseUpid` inverts the UPID format PVE writes (hex fields, `user@realm!token`) | web/src/lib/tasks.ts:21 | PROPERTY-TESTED | same | Fields contain no `:`, as in PVE |

## Not covered

Not examined (no claim is made about these):

- OIDC, passkeys and the app lock (server/src/auth/oidc.ts, server/src/routes/lock.ts,
  server/src/routes/security.ts).
- Request origin checks: `clientIp`, `hostAllowed`, `sameOrigin` (server/src/http.ts,
  server/src/console.ts). Only `clientIp` was read, for S6c.
- `netWriteDecision` (server/src/netguard.ts). Only the address helpers N1–N3 were tested.
- Alert channel egress (server/src/alerts/channels/egress.ts) and activity redaction
  (server/src/activity/redact.ts).
- The per-token rate limiter (server/src/agents/service.ts `rateLimit`).
- The WebSocket console proxy pass-through and back-pressure (server/src/console.ts `forward`).
  It needs live sockets; only the framing (W1–W3) was tested. The flow control of terminal
  output (server/src/term-output.ts) has example-based tests only.
- `alerts.json` (server/src/alerts/store.ts `normalize`). It shares `writeAtomic` with T2.
- Activity log rotation and parsing, backup coverage, the web firewall and network helpers, and
  guest power actions and task polling in the web app beyond `parseUpid`.
