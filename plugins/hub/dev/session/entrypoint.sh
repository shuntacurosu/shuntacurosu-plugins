#!/bin/bash
# Entry point of the session container.
#   session (default): write onboarded settings, start claude in tmux session "main", and keep running
#   anything else    : run the given command as is (for one-off checks with claude -p)
set -e

# Keep an interactive start from stopping at the login, theme choice or trust dialog
if [ ! -f "$HOME/.claude.json" ]; then
  cat > "$HOME/.claude.json" <<'JSON'
{
  "hasCompletedOnboarding": true,
  "bypassPermissionsModeAccepted": true,
  "theme": "dark",
  "projects": {
    "/workspace": {
      "hasTrustDialogAccepted": true,
      "hasCompletedProjectOnboarding": true
    }
  }
}
JSON
fi
mkdir -p "$HOME/.claude"
if [ ! -f "$HOME/.claude/settings.json" ]; then
  echo '{"skipDangerousModePermissionPrompt": true}' > "$HOME/.claude/settings.json"
fi

if [ "$1" != "session" ]; then
  exec "$@"
fi

PLUGIN_ARGS=""
for d in /mods/*/; do
  [ -f "${d}.claude-plugin/plugin.json" ] && PLUGIN_ARGS="$PLUGIN_ARGS --plugin-dir ${d%/}"
done

tmux new-session -d -s main -x 200 -y 50 \
  "claude --dangerously-skip-permissions ${CLAUDE_MODEL:+--model $CLAUDE_MODEL} $PLUGIN_ARGS ${CLAUDE_EXTRA_ARGS}; exec bash"
tmux set-option -t main history-limit 50000 >/dev/null
tmux set-option -g mouse on >/dev/null

# Keep the container alive while tmux is alive
while tmux has-session -t main 2>/dev/null; do sleep 2; done
