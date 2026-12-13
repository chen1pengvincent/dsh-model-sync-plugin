#!/bin/sh
# Detached relaunch helper. Run only as the LAST action of a turn: the agent host
# is a child of the Desktop app, so quitting kills the in-flight turn.
set -u
osascript -e 'tell application "DeepSeek Harness" to quit' >/dev/null 2>&1 || true
i=0
while pgrep -f 'DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' >/dev/null && [ "$i" -lt 60 ]; do
  i=$((i+1)); sleep 1
done
sleep 2
open -a 'DeepSeek Harness'
sleep 3
lsof -nP -iTCP:50197 -sTCP:LISTEN >/dev/null 2>&1 && echo "relaunched" || echo "relaunch: port not yet listening"
