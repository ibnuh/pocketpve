# The login shell the agents really get: oh-my-zsh style aliases and two short functions.
# Sourced before every Bash call (CLAUDE_ENV_FILE). Edit it to try another shell.
alias s='git status' n='nvim' sw='git switch' v='nvim .' k='kubectl' l='ls -lah' md='mkdir -p'
ss() { git stash }
ssp() { git stash pop }
