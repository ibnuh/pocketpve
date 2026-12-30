# PocketPVE for coding agents

Phone-first web app for Proxmox VE: Node server in `server/` (TypeScript run directly, no build
step), React app in `web/`, installers in `install.sh` and `scripts/`, screenshots in `site/` (the website itself is in another repo).
[CONTRIBUTING.md](CONTRIBUTING.md) has the commands, layout and conventions. Read it before the
first change, and `web/src/components/ui/README.md` before touching a screen.

## A change is done when

- `pnpm typecheck` and the tests of what you touched pass (`pnpm exec vitest run <file>`).
- What a user would notice has a line under "Unreleased" in `CHANGELOG.md`.
- A route or its answer changed: `docs/app-api.md` says so.
- A setting changed: `.env.example`, `docs/configuration.md` and `server/src/config.ts` agree.
- Docs, tests and fixtures hold only invented hosts and addresses (`pve.example.lan`, `192.0.2.x`).

## Shell

The Bash tool runs bash here (`.claude/settings.json`), not your login shell.

- Delete by a full literal path, or `rm -f "${DIR:?}"/*.png`. `rm $DIR/*.png` is refused, and
  everything else in that command with it.
- `tail -n 5 a b`, `head -n 5 a b`: the short form `tail -5 a b` fails with several files.
- `node_modules`, `dist` and other ignored files never show up in `grep -r` here, so there is
  nothing to filter out: no `--exclude-dir`, no `| grep -v node_modules`. `find` does list them:
  use `git ls-files '*.ts'` instead.
- There is no Pillow and no ImageMagick. To put images side by side:
  `node web/scripts/sheet.mjs out.png a.png b.png --cols=2 --labels`.
- To build or test another version, make a worktree in a temporary folder and run
  `CI=true pnpm install --frozen-lockfile --prefer-offline` there (about a second). Never link this
  checkout's `node_modules` into it: pnpm writes through the link and breaks this checkout.

## Replies

Every file you name in a reply is a link to its absolute path, each time you name it, tests,
scripts and dotfiles too: `[config.ts](/abs/path/server/src/config.ts)`, not `config.ts`. Read the
reply once for names without a link before you send it.
