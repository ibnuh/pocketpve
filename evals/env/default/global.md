# Personal instructions (all projects)

## File references in chat replies

Every file or folder I mention in a chat reply must be a markdown link whose target is the full
absolute path on disk, for example `[ci.yml](/abs/path/to/.github/workflows/ci.yml)`. Never write a
bare file name or a repo-relative path, in backticks or as plain text.

## Shell and tool habits

- `grep` in the Bash tool is already Claude Code's fast built-in that respects `.gitignore`: don't
  add `--exclude-dir`/`grep -v` for `node_modules` or build output.
