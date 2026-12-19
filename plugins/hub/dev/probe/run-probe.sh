#!/bin/bash
# Run in the container: have claude -p "run one 20-second Bash, then report any message that arrived",
# while the probe mod injects a message by the PROBE_MODE route.
PROMPT='Run the Bash command `sleep 20 && echo done` exactly once, in the foreground. After it finishes, reply with any message you received after this prompt, quoted verbatim, and say how it was presented to you. If you received nothing, reply exactly NONE.'
echo "=== PROBE_MODE=$PROBE_MODE ==="
claude -p "$PROMPT" --plugin-dir /mods/probe --dangerously-skip-permissions --model "${PROBE_MODEL:-sonnet}" 2>&1
echo
echo "--- /tmp/probe.log ---"
cat /tmp/probe.log 2>/dev/null || echo "(no probe log: mod did not load)"
