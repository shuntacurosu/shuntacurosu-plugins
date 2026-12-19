#!/bin/bash
# In the container: type $2 at the prompt of tmux session $1 and press Enter
tmux send-keys -t "$1" -l "$2"
sleep 0.5
tmux send-keys -t "$1" Enter
