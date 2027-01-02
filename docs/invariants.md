# What the property tests check

Most tests give the code one example and check the answer. The `*.invariant.test.ts` files, next
to the code they test, state a rule instead and try it on random input with
[fast-check](https://fast-check.dev). They cover the parts where a missed case would matter most:
what may reach Proxmox, who is signed in, and what an agent token may do.

The letter is the start of the test's name, so a failing `A1` is in the agent token tests.

| | Rule | Tests |
|---|---|---|
| P | A path or parameter that passes the checks reaches Proxmox exactly as it was checked: no traversal, no parameter sent twice, no second reading of the same value. Protecting more guests never allows more, and read-only mode refuses every change | [pvepath](../server/src/pvepath.invariant.test.ts) |
| B | No answer to the browser ever contains the Proxmox token | [boundary](../server/src/boundary.invariant.test.ts) |
| A | A token limited to some guests cannot touch or list any other. No token reaches a console, a shell or the guest agent. An update that asks for no fresh sign-in grants nothing new | [policy](../server/src/agents/policy.invariant.test.ts) |
| T | A revoked token never works again, and stored tokens load back as they were saved | [tokens](../server/src/agents/tokens.invariant.test.ts) |
| M | An approved request runs at most once, and only the request that was approved. Decided requests never change | [approvals](../server/src/agents/approvals.invariant.test.ts) |
| S | A changed, expired or foreign session cookie is refused. The sign-in limit holds for every spelling of an address, also when its table is full | [session](../server/src/session.invariant.test.ts) |
| O | A one-time code is accepted once, and only close to its time | [totp](../server/src/auth/totp.invariant.test.ts) |
| N, X | Every spelling of an address counts as the same address. No request reads a file outside the build | [netguard](../server/src/netguard.invariant.test.ts) |
| W | What is typed in the browser reaches the terminal byte for byte | [shell](../server/src/shell.invariant.test.ts) |
| C | After a change, no read returns an answer from before it | [readcache](../server/src/readcache.invariant.test.ts) |
| K | Backup coverage gives each guest the verdict that looking at every backup and every job for that guest gives | [backups](../server/src/backups.invariant.test.ts) |
| E | One open alert per subject, and a fuller storage never gets a milder one | [engine](../server/src/alerts/engine.invariant.test.ts) |
| F, U | A forecast is always a finite number, and does not depend on the order of the samples | [server](../server/src/forecast.invariant.test.ts), [web](../web/src/lib/forecast.invariant.test.ts) |
| H | Temperature charts stay small, also when the clock jumps | [temp-history](../server/src/temp-history.invariant.test.ts) |
| V | Sizes and percentages never read as "1024 KiB" or "NaN" | [format](../web/src/lib/format.invariant.test.ts) |

[Backup tests](../server/src/restore-test.invariant.test.ts) have property tests too: what is left
in the config of a temporary guest before it starts.

The approvals test is different: it walks through every state that two requests from two tokens
can reach, so within that size it is complete.

## Running them

They run with `pnpm test`, most of them with 100 random inputs per rule. For a longer search:

```sh
FC_RUNS=2000 pnpm vitest run $(git ls-files '*.invariant.test.ts')
MODEL_N=3 pnpm vitest run server/src/agents/approvals.invariant.test.ts   # three requests
```

## Not covered this way

These have example-based tests at most: OpenID Connect, passkeys and the app lock, the origin and
host checks, the guard on network changes, outgoing connections of the notification channels, the
per-token rate limit and the console proxy.
