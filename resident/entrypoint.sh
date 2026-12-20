#!/bin/sh
# Start a private virtual display for screenshots, then hand PID ownership to Node so
# signals from the container init reach the agent directly.
set -eu
if command -v Xvfb >/dev/null 2>&1 && [ "${PANTRYBOT_DISPLAY:-1}" != 0 ]; then
  Xvfb :99 -screen 0 1024x768x24 -nolisten tcp >/dev/null 2>&1 &
  i=0
  while [ $i -lt 50 ] && [ ! -S /tmp/.X11-unix/X99 ]; do i=$((i + 1)); sleep 0.1; done
  export DISPLAY=:99
fi
exec node bin/minecraft-agent.js "$@"
