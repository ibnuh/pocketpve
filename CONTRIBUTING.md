# Contributing to PocketPVE

Thanks for helping. Bug reports, fixes, documentation and small focused features are all
welcome. For anything larger than a bug fix, please open an issue first so we can agree
on the approach before you spend time on it.

Security problems are the exception: do not open a public issue, see
[SECURITY.md](SECURITY.md).

## Development setup

You need:

- **Node.js 26** for development (24 is the minimum the app supports, and CI tests both).
- **pnpm**, the version pinned in `package.json` (`packageManager`). The easiest way is
  `corepack enable`, which picks it up automatically.
- For the SSH node shell and temperatures: `ssh` and `python3`.
- A Proxmox VE host to talk to, ideally a test host or a nested Proxmox VM rather than the
  one that runs your home. Most UI work can also be done against mocked data (see
  [Screenshots](#screenshots-and-mocked-data)).

```sh
git clone https://github.com/ibnuh/pocketpve.git
cd pocketpve
corepack enable
pnpm install
cp .env.example .env && chmod 600 .env    # fill it in, see docs/install.md
pnpm dev
```

`pnpm dev` runs the server with `--watch` on `PORT` (default 8600) and Vite on port 5173,
which proxies `/api` (websockets included) to the server. Open `http://localhost:5173`.
From a phone on the same network use the machine's address with port 5173; if
`APP_ALLOWED_HOSTS` is set, add that `host:5173` to it.

`.env` holds a real API token: never commit it (it is in `.gitignore`), and do not paste
its contents into issues or pull requests.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Server and Vite together (`dev:server` + `dev:web`) |
| `pnpm dev:server` | Only the server: `node --env-file=.env --watch server/src/index.ts` |
| `pnpm dev:web` | Only Vite on port 5173 |
| `pnpm build` | Builds the frontend into `dist/` |
| `pnpm build:demo` | Builds the in-browser demo (simulated backend) into `site/demo/` |
| `pnpm e2e:demo` | End-to-end check of the built demo at phone width (needs `pnpm build:demo` first and a Chromium Playwright can launch, or `CHROME_PATH`) |
| `pnpm e2e:desktop` | The same build with a mouse at desktop widths: guest table, host switcher, console, no screen overflowing sideways |
| `pnpm e2e:trouble` | The real build and server against fake Proxmox hosts, one switched off (needs `pnpm build` and `openssl`) |
| `pnpm bench:shift` | How far each screen of the same build jumps while it loads on a slow, uneven network, on a phone and a desktop; CI fails above 0.025. `--only=<text> --verbose` names what moved, `--shard=1/2` runs half of it |
| `pnpm start` | Production server, serving `dist/` |
| `pnpm typecheck` | `tsc` for `server/` and `web/` |
| `pnpm test` | Unit tests (Vitest) |

Before you open a pull request, run what CI runs:

```sh
pnpm typecheck && pnpm test && pnpm build && pnpm build:demo
pnpm e2e:demo && pnpm e2e:desktop
pnpm bench:shift --seeds=1 --max=0.025
shellcheck install.sh scripts/pve-setup.sh scripts/pve-install.sh   # if you changed a shell script
```

`node --env-file=.env server/scripts/console-e2e.ts [http://127.0.0.1:8600]` checks the
console bridges against a running server and a real host. It opens consoles; on the host
shell it runs only `echo`, `stty size` and `exit`. Set `LXC_VMID` and `VNC_VMID` to guests
of yours, or to `0` to skip those steps.

`node web/scripts/term-bench.mjs` (after `pnpm build`) measures the terminal on a slow phone and
a slow link, with a local bash and no host: opening, typing, Ctrl+C in a flood, a full-screen
program, a flood of output, a flood over links from slow to fast, a VM's display, a long paste and
scrolling. `--root=<other checkout>` measures another build, to compare before and after.
`node scripts/bench/console-path.ts` measures the server's half alone (`--roots=<old>,<new>`). `node web/scripts/perf.mjs` does the same for the other screens, with
invented data: how often they redraw, long tasks and layout shifts (`--list` names the scenarios).
`node scripts/bench/net-drop.ts` measures how soon the app has fresh data after its connections
died without a word, and what it sends to a server that is only slow.
`node web/scripts/quick-bench.mjs` times the quick switcher with 20 to 5000 guests
(`--root=<before>,<after>` measures two builds in turns).

`node web/scripts/guest-list-bench.mjs` (after `pnpm build`) times the guest list with 20, 100
and 1,000 guests: opening it, clearing a search, a poll, scrolling and typing. `--check` tests that
every guest stays reachable, with its latest numbers, also for a screen reader, after a switch to
another host and in a browser that cannot group rows (Safari before 16.4).

`node scripts/bench/first-visit.mjs` (after `pnpm build`) measures the start of the server and
the first visit after it: time to Home, processor time of the server and bytes sent. `--quota=25%`
gives the server a small CPU, `--net=1600` or `--net=400` the phone a slow link,
`--root=<other checkout>` compares.

`node scripts/bench/backups.ts` measures a cold read of backup coverage against an invented cluster,
`--roots=<old>,<new>` two checkouts in turns, `--silent` with a node that never answers.
`node scripts/bench/coverage-cpu.ts` measures what the coverage of up to 4,000 guests costs the
server's processor, and `node web/scripts/backups-bench.mjs` (after `pnpm build`) the Backups screen
with 20 to 1,000 guests: opening it, a filter and a guest's sheet.
`node scripts/bench/address-search.mjs` (after `pnpm build`) does the same for searching an IP address
while some guest agents are silent (`--guests=20 --silent=2`).
`node scripts/bench/slow-reads.mjs` (no build needed) measures Home's poll and a Start tap while a
silent guest agent or a dead NAS holds up other reads of the same host, and how many connections
screens open on a healthy one. `--only=home|sweep|healthy` runs one part, `--root=<other checkout>` compares.
`node scripts/bench/steady-poll.mjs` measures what an open app costs while nothing, one value or every
counter changes, with 100 and 1,000 guests: processor time of the server and bytes per poll, and with
`--phone` (after `pnpm build`) main thread time of Home. `--roots=<old>,<new>` measures two checkouts in turns.
`node scripts/bench/overview-onboot.mjs` polls the All hosts overview of a large host with many stopped
guests: how long each answer takes and when the list of those that start at boot is whole.
`node scripts/bench/ssh-connections.ts` counts the SSH connections of an idle server to an sshd of its
own, in 12 real minutes (`--no-sensors`: a host without `lm-sensors`).

`node scripts/bench/long-logs.ts` (after `pnpm build`) measures how long a firewall, service or
task log takes to open on a slow phone link, with `--what=follow` what each new line costs, and with
`--what=filter` each key in the search box. `--lines=300` for a short one, `--mbit=0.128 --noisy`
for a very slow link, `--scan=12000` for a slow Proxmox, `--root=<other checkout>` compares.

`node scripts/bench/server-stores.ts` measures the server's own stores (activity log, alerts,
temperature history, sessions) with full files: how long each read and write takes, how long it holds
up everything else, and memory. `--part=activity --only=search` runs some,
`--roots=<old>,<new>` compares two checkouts in turns.

## Project layout

- `server/`: the Node server, TypeScript run directly by Node (type stripping, no build
  step), on Hono. Tests sit next to the code as `*.test.ts`. The API the frontend uses is
  documented in [docs/app-api.md](docs/app-api.md); keep that file in step with changes.
- `web/`: the React frontend, built with Vite.
- `scripts/pve-setup.sh`, `install.sh`, `scripts/pve-install.sh`: the token setup, the
  installer and the one-command install on the Proxmox host (a new LXC container running
  `install.sh`) (bash, shellcheck clean).
- `site/`: the screenshots, the scripts that make them, and the built demo. The website,
  <https://ibnuhx.com/pocketpve>, is kept in the repository of ibnuhx.com;
  `pnpm site:copy <its checkout>` builds the demo and copies it there with the images the pages use.
- `AGENTS.md`, `.claude/`: what coding agents are told in this repo; [evals/](evals/README.md)
  measures whether a change to them helps.
- `docs/`: installation guide, configuration reference, feature list, API reference, and
  [what the property tests check](docs/invariants.md).

## Code conventions

- **UI**: build screens from the kit in `web/src/components/ui/` and its tokens. Read
  [web/src/components/ui/README.md](web/src/components/ui/README.md) first: no raw
  colours, new radii or one-off components; status is never colour alone; every number
  uses tabular figures.
- **Phone first**: check every change at 360 to 390 px wide, in light and dark, with
  touch targets of at least 44 px.
- **Server**: the server is the security boundary. Anything that changes what reaches
  Proxmox must respect `READ_ONLY`, `PROTECTED_VMIDS` and the CSRF and origin checks, and
  needs a test. Never log or return the API token or the session secret.
- **TypeScript**: strict, no `any` where a type can be named. Keep dependencies few;
  explain a new one in the pull request.
- **Docs**: when you add or change a setting, update `.env.example`,
  [docs/configuration.md](docs/configuration.md) and `config.ts` together; a new feature
  also goes into [docs/features.md](docs/features.md) with the privileges it needs. Keep them
  short. Use repository-relative paths and placeholder hosts (`pve.example.lan`, `192.0.2.x`,
  `10.20.0.x`) in docs, tests and fixtures, never data from your own network.

## Screenshots and mocked data

`web/scripts/shots.mjs --mock` screenshots every route from invented data in
`web/scripts/fixtures.mjs` with no server; `site/scripts/capture.mjs` produces the
images on the website and in the README from `site/scripts/demo-fixtures.mjs`. It
answers every `/api` request itself, never forwards one, and refuses to write images when a
request was not mocked. Both need Vite running (`pnpm dev:web`, or `pnpm exec vite` alone
with `--base=` pointing at it) and a Chromium that Playwright can launch. Screenshots go to `shots/`,
which is ignored by git. Do not commit screenshots taken against a real host.

The README hero (`docs/assets/readme/hero-*.webp`) is composed from those images by
`node web/scripts/readme-hero.mjs`; re-run it after the screenshots change.

## Pull requests

- Keep each pull request to one change, with a description of what and why, and how you
  tested it (which Proxmox VE version, phone or browser).
- Add a line to the top, unreleased version in [CHANGELOG.md](CHANGELOG.md) for anything
  a user would notice.
- Include screenshots for UI changes, made with mocked data.
- By contributing you agree that your contribution is licensed under the
  [MIT License](LICENSE).
