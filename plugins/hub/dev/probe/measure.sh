#!/bin/bash
# Re-measures, per route, whether a mod can insert a message during a turn.
# Use it to check that delivery still behaves the same after a Claude Code update (calls the model 3 times).
#
#   CLAUDE_CODE_OAUTH_TOKEN=... ./measure.sh            # append / selfsend / submit in order
#   CLAUDE_CODE_OAUTH_TOKEN=... ./measure.sh append     # just one
#
# Each run has claude -p run a 20-second Bash, and 8 seconds in the probe mod inserts a message by that route.
# In the output timeline, look at the time of "inject" and of the "turn.step" after it. Expected (2.1.322):
#   append   … read at the turn.step right after Bash finishes; the answer contains the codeword PINEAPPLE-42
#   selfsend … isDelivered:false (sending to self is rejected). The answer is NONE
#   submit   … arrives as a separate turn after the turn ends
#
# Comparing with the built-in SendMessage needs interactive sessions: in the container, start interactive.sh twice
# (A none / B none). While A runs `bash /mods/probe/wait.sh 30`,
# have B send a SendMessage, then compare the session.receive and turn.step times in /tmp/probe-A.log.
set -eu
: "${CLAUDE_CODE_OAUTH_TOKEN:?set CLAUDE_CODE_OAUTH_TOKEN}"

here=$(cd "$(dirname "$0")" && pwd)
if command -v cygpath >/dev/null 2>&1; then here=$(cygpath -w "$here"); fi
export MSYS_NO_PATHCONV=1

docker build -q -t hub-dev-session "$(dirname "$0")/../session" >/dev/null

for mode in "${@:-append selfsend submit}"; do
  for one in $mode; do
    docker run --rm -e CLAUDE_CODE_OAUTH_TOKEN -e PROBE_MODE="$one" -e PROBE_MODEL="${PROBE_MODEL:-sonnet}" \
      -v "$here:/mods/probe:ro" hub-dev-session bash /mods/probe/run-probe.sh
    echo
  done
done
