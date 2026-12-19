#!/bin/bash
# Drives tmux in the session containers of the test environment (docker-compose.yml) from outside.
#   tm.sh type <container> <text>   type text (no Enter)
#   tm.sh say  <container> <text>   type text and press Enter
#   tm.sh key  <container> <key>..  send tmux key names (Enter, Tab, Escape, C-c ...)
#   tm.sh cap  <container> [lines]  show the screen (the last [lines] non-empty lines)
export MSYS_NO_PATHCONV=1
cmd=$1; c=$2; shift 2
case "$cmd" in
  type) docker exec "$c" tmux send-keys -t main -l "$1" ;;
  say)  docker exec "$c" tmux send-keys -t main -l "$1"; sleep 0.6; docker exec "$c" tmux send-keys -t main Enter ;;
  key)  docker exec "$c" tmux send-keys -t main "$@" ;;
  cap)  docker exec "$c" tmux capture-pane -p -t main | grep -v '^\s*$' | tail -n "${1:-25}" ;;
  *) echo "usage: tm.sh type|say|key|cap <container> ..." >&2; exit 2 ;;
esac
