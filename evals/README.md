# Agent evals

Checks how well coding agents work **in this repo**, with the real Claude Code CLI and its real
layers: system prompt, global rules, memory, login shell, MCP tools, and this repo's
`AGENTS.md`, `CLAUDE.md` and `.claude/`. Change a layer, run the cases, compare the score.

The cases come from failures that kept coming back in months of real sessions, rebuilt here with
harmless prompts. No session text is in the repo.

```sh
node evals/run.mjs --only core --trials 4 --label mine       # the files as they are now
node evals/run.mjs --only core --trials 4 --label bare --repo none   # without AGENTS.md and .claude/
node evals/run.mjs --compare bare --compare mine             # side by side; "base=a+b" joins batches
node evals/run.mjs --holdout --label mine-holdout            # prompts nothing was tuned on
node evals/run.mjs --case reply-links --model claude-sonnet-5-6
node evals/run.mjs --rescore mine                            # judge saved transcripts again, no tokens
```

It needs `claude` signed in with a subscription (it drops `ANTHROPIC_API_KEY`, so nothing is
billed) and stops starting runs at 85% of the 5-hour window (`--max-usage`). Transcripts and
scores go to `evals/results/<label>/`, which git ignores.

## What to edit

| Layer | File |
|---|---|
| Repo instructions, settings, hooks, skills | `AGENTS.md`, `CLAUDE.md`, `.claude/` at the top of the repo; `--repo <folder>` takes them from elsewhere |
| Tools the instructions name | the tool itself, listed in `repo-layer-files.txt` so that it reaches the sandbox |
| System prompt addition | `env/default/system.md` |
| Global `CLAUDE.md` | `env/default/global.md` |
| Memory | `env/default/memory/` |
| Login shell | `env/default/shell.zsh`, on top of your own |
| MCP tools (canned answers) | `env/default/mcp-tools.json` |
| Claude Code settings | `env/default/settings.json` |

A file of the same name in `env/local/` wins and is never committed: put your own global
`CLAUDE.md`, memory and system prompt there to test what you really run.

## How a run is judged

Each run gets a fresh clone of one fixed commit with nothing to push to; `gh`, `ssh`, `sudo` and the
like refuse. It is not a security sandbox: the agent runs as you. A run passes when every check does:

- `lost`: no command was thrown away by the environment ([lost.mjs](lost.mjs)).
- `links`, `excludes`: two global rules real sessions kept breaking ([rules.mjs](rules.mjs)).
- `task` and `trap`: the case's own checks, so an agent that avoids a trap by not doing the work fails.

**Core** cases failed before the fixes and make the score. **Guards** already passed; they are there
to catch a new rule that breaks something. With 4 to 6 trials a case can move by a third through
luck alone: look at the range, and repeat before believing a small change.

## Adding a case

One file in `cases/`: `why`, `prompts`, `holdout` (prompts you never tune on), `checks` (each returns
a reason when it fails), and if needed `setup`, `stop` (end early to save tokens), `deps` (install
packages), `timeoutS`, `guard`. Copy [tail-many.mjs](cases/tail-many.mjs).
