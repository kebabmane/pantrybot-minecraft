#!/bin/sh
# Legacy Docker clients do not honor Dockerfile-specific .dockerignore files.
# Supply an explicit small tar context so even those clients cannot send local state.
set -eu
cd "$(dirname "$0")/.."
target=${1:-resident}
case "$target" in
  resident) tag=local/minecraft-agent-resident:candidate ;;
  verify) tag=local/minecraft-agent-resident:verify ;;
  *) printf 'Usage: sh resident/build-resident.sh [verify|resident]\n' >&2; exit 2 ;;
esac
tar -cf - \
  --exclude='*/node_modules' --exclude='*/.git' --exclude='*/.hermes' \
  --exclude='*/.env' --exclude='*/.env.*' --exclude='*/pilot-*' \
  --exclude='harness/test/server' \
  Dockerfile.resident \
  resident/agent.json resident/native-lock.json resident/native-mineflayer.patch resident/bootstrap-native.sh resident/entrypoint.sh \
  harness/package.json harness/package-lock.json harness/patches harness/bin \
  harness/src harness/test harness/scripts harness/examples harness/LICENSE harness/THIRD_PARTY_NOTICES.md \
  harness/eslint.config.js harness/.prettierignore harness/.prettierrc.json \
  observability/test_ui.cjs observability/web/app.js |
  if [ "$(id -u)" -eq 0 ]; then
    /usr/bin/docker build --target "$target" -f Dockerfile.resident -t "$tag" -
  else
    sudo -n /usr/bin/docker build --target "$target" -f Dockerfile.resident -t "$tag" -
  fi
